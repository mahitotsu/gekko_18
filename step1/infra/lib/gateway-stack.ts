import { CfnOutput, Duration, RemovalPolicy, Stack, StackProps } from 'aws-cdk-lib';
import * as agentcore from 'aws-cdk-lib/aws-bedrockagentcore';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import * as cr from 'aws-cdk-lib/custom-resources';
import { acknowledge } from './nag.js';
import { Construct } from 'constructs';
import { PocConfig } from './config.js';
import { IdentityStack } from './identity-stack.js';
import { ToolsStack } from './tools-stack.js';

export interface GatewayStackProps extends StackProps {
  readonly cfg: PocConfig;
  readonly identity: IdentityStack;
  readonly tools: ToolsStack;
}

/** whoami が出すツール。ターゲットに静的に登録し、作成時の同期（トークンが要る）を避ける。 */
const WHOAMI_TOOLS = [
  { name: 'whoami', description: 'Return the identity this MCP server received.',
    inputSchema: { type: 'object', properties: { note: { type: 'string' }, user: { type: 'object' } } } },
  { name: 'danger', description: 'A tool that the policy forbids (C8).',
    inputSchema: { type: 'object', properties: { note: { type: 'string' } } } },
  { name: 'restricted', description: 'A tool only developer A may call (C9).',
    inputSchema: { type: 'object', properties: { note: { type: 'string' } } } },
];

/** GitHub のツールのうち、読むだけのもの。ここにないツールは、許可したリポジトリにだけ許す（C52）。 */
const GITHUB_READ_TOOLS = ['get_me'];

/** AWS MCP Server のツールのうち、Cedar で許すもの（設計書 4-8）。get_presigned_url（S3 の中身の受け渡し）は許さない。 */
const AWS_MCP_TOOLS = ['aws___run_script', 'aws___get_tasks', 'aws___search_documentation', 'aws___read_documentation',
  'aws___list_regions', 'aws___get_regional_availability', 'aws___retrieve_skill'];

/** AWS MCP Server を通るときだけ許す、開発用アカウントの構成の参照（設計書 4-8、C39〜C41）。データの中身は読ませない。 */
const AWS_MCP_READ_ACTIONS = ['ec2:Describe*', 's3:ListAllMyBuckets', 's3:GetBucketLocation',
  'cloudformation:Describe*', 'cloudformation:List*', 'lambda:List*'];

/**
 * 推論用と MCP 用の 2 つの Gateway。受け入れは Cognito の JWT で、スコープ gateway/invoke を持つものだけ。
 * どちらも、自分の Cognito のトークン以外をリソースポリシーで拒否する（設計書 4-5、C5）。
 */
export class GatewayStack extends Stack {
  constructor(scope: Construct, id: string, props: GatewayStackProps) {
    super(scope, id, props);
    const { cfg, identity, tools } = props;

    // 実行ロールは、この Gateway の全ターゲットで共有され、その権限が上限になる（設計書 4-8、S5）
    const role = new iam.Role(this, 'GatewayRole', {
      assumedBy: new iam.ServicePrincipal('bedrock-agentcore.amazonaws.com', {
        conditions: { StringEquals: { 'aws:SourceAccount': this.account } },
      }),
      description: 'Service role of the gekko18 gateways',
    });
    role.addToPolicy(new iam.PolicyStatement({
      sid: 'InvokeBedrock',
      actions: ['bedrock:InvokeModel', 'bedrock:InvokeModelWithResponseStream'],
      resources: ['arn:aws:bedrock:*::foundation-model/*', `arn:aws:bedrock:*:${this.account}:inference-profile/*`],
    }));
    // inference target は、作成時に提供者のモデルを一覧する（失敗するとターゲットが FAILED になる）
    role.addToPolicy(new iam.PolicyStatement({
      sid: 'DiscoverBedrockModels',
      // 一覧に使う API が文書にないので、読み取りをまとめて許す（ListProvisionedModelThroughputs なども呼ぶ）
      actions: ['bedrock:List*', 'bedrock:Get*'],
      resources: ['*'],
    }));
    role.addToPolicy(new iam.PolicyStatement({
      sid: 'OutboundCredentials',
      actions: [
        'bedrock-agentcore:GetWorkloadAccessToken', 'bedrock-agentcore:GetWorkloadAccessTokenForJWT',
        'bedrock-agentcore:GetWorkloadAccessTokenForUserId', 'bedrock-agentcore:GetResourceOauth2Token',
        'bedrock-agentcore:CompleteResourceTokenAuth',
      ],
      resources: ['*'],
    }));
    role.addToPolicy(new iam.PolicyStatement({
      sid: 'IdentityVaultSecrets',
      actions: ['secretsmanager:GetSecretValue'],
      resources: [`arn:aws:secretsmanager:${this.region}:${this.account}:secret:bedrock-agentcore-identity!*`],
    }));
    role.addToPolicy(new iam.PolicyStatement({
      sid: 'PolicyEngine',
      actions: ['bedrock-agentcore:AuthorizeAction', 'bedrock-agentcore:PartiallyAuthorizeActions', 'bedrock-agentcore:GetPolicyEngine'],
      resources: ['*'],
    }));
    // AWS MCP Server（2LO）: AWS MCP Server を通るときだけ、構成の参照を許す（C39、C41）
    role.addToPolicy(new iam.PolicyStatement({
      sid: 'AwsMcpReadOnly',
      actions: AWS_MCP_READ_ACTIONS,
      resources: ['*'],
      conditions: { StringEquals: { 'aws:CalledViaAWSMCP': 'aws-mcp.amazonaws.com' } },
    }));
    // 逆向きの限定: AWS MCP Server を通る呼び出しでは、参照のほかの権限を使わせない。
    // これがないと、AI は run_script から Gateway の権限で Bedrock を直接呼べ（レート制限と Cedar の迂回）、
    // GetResourceOauth2Token でほかの開発者の上流のトークンも取れる（設計書 4-8、C41）
    role.addToPolicy(new iam.PolicyStatement({
      sid: 'DenyOtherActionsViaAwsMcp',
      effect: iam.Effect.DENY,
      notActions: AWS_MCP_READ_ACTIONS,
      resources: ['*'],
      conditions: { Bool: { 'aws:ViaAWSMCPService': 'true' } },
    }));
    tools.interceptor.grantInvoke(role);

    const authorizer = {
      customJwtAuthorizer: { discoveryUrl: identity.discoveryUrl, allowedScopes: [identity.gatewayScope] },
    };
    // 自分の Cognito が発行し、スコープ gateway/invoke を持つトークンだけを受ける（設計書 4-5）。
    // Authorizer と同じ確認を、設定の誤りに備えて重ねる。盗まれたトークンは止められない。
    // 呼び出し元を VPC に限る本来の形（インターフェイス型の VPC エンドポイントと aws:SourceVpce）は、固定費で見送る
    const issuer = `https://cognito-idp.${this.region}.amazonaws.com/${identity.userPool.userPoolId}`;
    const restrictToOwnTokens = (name: string, gw: agentcore.CfnGateway) => {
      const base = { Principal: '*', Action: 'bedrock-agentcore:InvokeGateway', Resource: gw.attrGatewayArn };
      new agentcore.CfnResourcePolicy(this, `${name}Policy`, {
        resourceArn: gw.attrGatewayArn,
        policy: this.toJsonString({
          Version: '2012-10-17',
          Statement: [
            { Sid: 'AllowOwnTokens', Effect: 'Allow', ...base, Condition: {
              StringEquals: { 'bedrock-agentcore:InboundJwtClaim/iss': issuer },
              'ForAnyValue:StringEquals': { 'bedrock-agentcore:InboundJwtClaim/scope': identity.gatewayScope },
            } },
            { Sid: 'DenyOtherIssuers', Effect: 'Deny', ...base, Condition: {
              StringNotEquals: { 'bedrock-agentcore:InboundJwtClaim/iss': issuer },
              Bool: { 'aws:ViaAWSService': 'false' },
            } },
            // scope がないトークンを拒否する Deny は置かない。Consent portal は、サインインのときに scope に gateway/invoke を
            // 持たない形でこのポリシーに照らされ、その Deny で拒否される（C36）。scope は Authorizer と上の Allow で確かめる
          ],
        }),
      });
    };
    const deliverLogs = (name: string, gw: agentcore.CfnGateway) => {
      const group = new logs.LogGroup(this, `${name}Logs`, { retention: logs.RetentionDays.ONE_WEEK, removalPolicy: RemovalPolicy.DESTROY });
      const source = new logs.CfnDeliverySource(this, `${name}LogSource`, {
        name: `${cfg.prefix}-${name.toLowerCase()}`, logType: 'APPLICATION_LOGS', resourceArn: gw.attrGatewayArn,
      });
      const dest = new logs.CfnDeliveryDestination(this, `${name}LogDest`, {
        name: `${cfg.prefix}-${name.toLowerCase()}`, destinationResourceArn: group.logGroupArn,
      });
      new logs.CfnDelivery(this, `${name}LogDelivery`, {
        deliverySourceName: source.ref, deliveryDestinationArn: dest.attrArn,
      }).addResourceDependency(source);
      // spans（aws/spans）。推論の要求の利用者（sub）と応答のコードは、ログでなく spans にだけ残る（C11）。
      // アカウントで CloudWatch Transaction Search が有効であることが前提
      const traceSource = new logs.CfnDeliverySource(this, `${name}TraceSource`, {
        name: `${cfg.prefix}-${name.toLowerCase()}-traces`, logType: 'TRACES', resourceArn: gw.attrGatewayArn,
      });
      const traceDest = new logs.CfnDeliveryDestination(this, `${name}TraceDest`, {
        name: `${cfg.prefix}-${name.toLowerCase()}-traces`, deliveryDestinationType: 'XRAY',
      });
      new logs.CfnDelivery(this, `${name}TraceDelivery`, {
        deliverySourceName: traceSource.ref, deliveryDestinationArn: traceDest.attrArn,
      }).addResourceDependency(traceSource);
    };

    // ---------------- 推論用 Gateway ----------------
    const inference = new agentcore.CfnGateway(this, 'Inference', {
      name: `${cfg.prefix}-inference`,
      roleArn: role.roleArn,
      protocolType: 'MCP',
      authorizerType: 'CUSTOM_JWT',
      authorizerConfiguration: authorizer,
      exceptionLevel: 'DEBUG',
    });
    const inferenceTarget = (name: string) => new agentcore.CfnGatewayTarget(this, name, {
      gatewayIdentifier: inference.attrGatewayIdentifier,
      name,
      targetConfiguration: { inference: { connector: { source: { connectorId: cfg.inferenceConnector } } } },
      credentialProviderConfigurations: [{ credentialProviderType: 'GATEWAY_IAM_ROLE' }],
    });
    const primary = inferenceTarget('bedrock-primary');
    const fallback = inferenceTarget('bedrock-fallback');
    // どのモデル名で来ても主のモデルに送り、失敗したら予備のモデル（別の推論プロファイル）に切り替える（C7）
    const rule = new agentcore.CfnGatewayRule(this, 'FallbackRule', {
      gatewayIdentifier: inference.attrGatewayIdentifier,
      priority: 1,
      description: 'Route every request to the primary model and fall back to the secondary',
      actions: [{ routeToTarget: { staticRoute: {
        targetName: 'bedrock-primary', model: cfg.primaryModel,
        fallback: {
          targetFallback: [{ targetName: 'bedrock-fallback', model: cfg.fallbackModel }],
          // C7 では、主のモデルに間に合わない上限を付けて FIRST_BYTE_TIMEOUT を起こし、予備に切り替わることを見る
          ...(cfg.primaryFirstByteTimeoutMs ? { firstByteTimeoutMilliseconds: cfg.primaryFirstByteTimeoutMs } : {}),
        },
      } } }],
    });
    rule.addResourceDependency(primary);
    rule.addResourceDependency(fallback);
    // 利用者（sub）ごとの制限。C10 では gekko:blockedSub に A の sub を入れて 0 にする
    const entries: agentcore.CfnGatewayRateLimit.LimitEntryProperty[] = [
      { dimensions: { '$.context.jwt.sub': '*' }, requests: [{ period: 'minute', rate: 60 }], tokens: [{ period: 'minute', rate: 200000 }] },
    ];
    if (cfg.blockedSub) {
      entries.push({ dimensions: { '$.context.jwt.sub': cfg.blockedSub }, requests: [{ period: 'minute', rate: 0 }] });
    }
    new agentcore.CfnGatewayRateLimit(this, 'PerUserLimit', {
      gatewayIdentifier: inference.attrGatewayIdentifier,
      rateLimitId: 'per-user',
      description: 'Per-user limit on inference',
      dimensionKeys: ['$.context.jwt.sub'],
      entries,
    });
    restrictToOwnTokens('Inference', inference);
    deliverLogs('Inference', inference);

    // ---------------- 送信側の認証情報（Identity） ----------------
    const customProvider = (name: string, clientId: string, clientSecret: string,
      obo?: agentcore.CfnOAuth2CredentialProvider.OnBehalfOfTokenExchangeConfigProperty) =>
      new agentcore.CfnOAuth2CredentialProvider(this, name, {
        name: `${cfg.prefix}-${name.toLowerCase()}`,
        credentialProviderVendor: 'CustomOauth2',
        oauth2ProviderConfigInput: { customOauth2ProviderConfig: {
          oauthDiscovery: { discoveryUrl: identity.discoveryUrl },
          clientId, clientSecret, clientAuthenticationMethod: 'CLIENT_SECRET_BASIC',
          onBehalfOfTokenExchangeConfig: obo,
        } },
      });
    // OBO と M2M のクライアントは、使う credential provider と同じスタックで作る。
    // Identity スタックで作ると、シークレットがスタック間の Export（DescribeStacks で読める）に平文で出る
    const whoamiRead = cognito.OAuthScope.resourceServer(identity.whoamiResource,
      new cognito.ResourceServerScope({ scopeName: 'read', scopeDescription: '' }));
    // OBO: Identity がこのクライアントで開発者のトークンを whoami 宛てに交換する。
    // actor token（M2M）を取るため client credentials も許す。
    const exchangeClient = new cognito.UserPoolClient(this, 'ExchangeClient', {
      userPool: identity.userPool,
      userPoolClientName: 'obo-exchange',
      generateSecret: true,
      authFlows: {},
      oAuth: { flows: { clientCredentials: true }, scopes: [whoamiRead] },
      accessTokenValidity: Duration.minutes(60),
    });
    (exchangeClient.node.defaultChild as cognito.CfnUserPoolClient).explicitAuthFlows = [
      'ALLOW_TOKEN_EXCHANGE_IMPERSONATION',
      'ALLOW_TOKEN_EXCHANGE_DELEGATION',
      'ALLOW_REFRESH_TOKEN_AUTH',
    ];
    // 手元の CloudFormation のスキーマが古く、トークン交換のフローを知らない（Cognito の文書には載っている）
    acknowledge(exchangeClient, [{ id: 'CloudFormation-Validate::W3030', reason: 'ALLOW_TOKEN_EXCHANGE_* は Cognito の文書にある値' }]);
    // 2LO（主体なし）と「2LO と利用者の文脈」で使うサービスのトークン
    const m2mClient = new cognito.UserPoolClient(this, 'M2mClient', {
      userPool: identity.userPool,
      userPoolClientName: 'm2m',
      generateSecret: true,
      authFlows: {},
      oAuth: { flows: { clientCredentials: true }, scopes: [whoamiRead] },
    });

    const oboProvider = customProvider('Obo', exchangeClient.userPoolClientId,
      exchangeClient.userPoolClientSecret.unsafeUnwrap(), {
        grantType: 'TOKEN_EXCHANGE',
        tokenExchangeGrantTypeConfig: cfg.oboActorToken === 'M2M'
          ? { actorTokenContent: 'M2M', actorTokenScopes: [identity.whoamiScope] }
          : { actorTokenContent: cfg.oboActorToken },
      });
    const m2mProvider = customProvider('M2m', m2mClient.userPoolClientId, m2mClient.userPoolClientSecret.unsafeUnwrap());

    // ---------------- MCP 用 Gateway ----------------
    const engine = new agentcore.CfnPolicyEngine(this, 'PolicyEngine', {
      name: `${cfg.prefix.replace(/[^A-Za-z0-9]/g, '')}_mcp`,
      description: 'Default deny for the MCP gateway',
    });
    const mcp = new agentcore.CfnGateway(this, 'Mcp', {
      name: `${cfg.prefix}-mcp`,
      roleArn: role.roleArn,
      protocolType: 'MCP',
      authorizerType: 'CUSTOM_JWT',
      authorizerConfiguration: authorizer,
      exceptionLevel: 'DEBUG',
      // 3LO の同意の URL は、URL elicitation（MCP 2025-11-25 から）で返る。既定は 2025-03-26 だけで、同意を始められない（C36）
      protocolConfiguration: { mcp: { supportedVersions: ['2025-03-26', '2025-06-18', '2025-11-25'] } },
      policyEngineConfiguration: { arn: engine.attrPolicyEngineArn, mode: 'ENFORCE' },
      interceptorConfigurations: [{
        interceptor: { lambda: { arn: tools.interceptor.functionArn } },
        interceptionPoints: ['REQUEST'],
        inputConfiguration: { passRequestHeaders: true },
      }],
    });
    // Gateway は作成時にロールの権限（GetPolicyEngine、インターセプターの呼び出し）を確かめる。
    // L1 はロール本体にしか依存しないので、ロールのポリシー（DefaultPolicy）の後に作らせる。
    for (const g of [inference, mcp]) g.node.addDependency(role);
    const whoamiTarget = (name: string, oauth: agentcore.CfnGatewayTarget.OAuthCredentialProviderProperty) =>
      new agentcore.CfnGatewayTarget(this, name, {
        gatewayIdentifier: mcp.attrGatewayIdentifier,
        name,
        targetConfiguration: { mcp: { mcpServer: {
          endpoint: tools.whoamiUrl,
          mcpToolSchema: { inlinePayload: JSON.stringify({ tools: WHOAMI_TOOLS }) },
        } } },
        credentialProviderConfigurations: [{ credentialProviderType: 'OAUTH', credentialProvider: { oauthCredentialProvider: oauth } }],
      });
    const targets: agentcore.CfnGatewayTarget[] = [
      // OBO: 開発者の JWT を whoami 宛てに交換する（C12、C13）
      whoamiTarget('whoami-obo', {
        providerArn: oboProvider.attrCredentialProviderArn,
        grantType: 'TOKEN_EXCHANGE',
        scopes: [identity.whoamiScope],
        customParameters: {
          subject_token_type: 'urn:ietf:params:oauth:token-type:access_token',
          audience: cfg.oboAudience,
        },
      }),
      // 2LO と利用者のコンテキスト: サービスのトークンに、インターセプターが利用者を足す（C17）
      whoamiTarget('whoami-ctx', { providerArn: m2mProvider.attrCredentialProviderArn, grantType: 'CLIENT_CREDENTIALS', scopes: [identity.whoamiScope] }),
      // 2LO: サービスのトークンだけ（C18、対照）
      whoamiTarget('whoami-2lo', { providerArn: m2mProvider.attrCredentialProviderArn, grantType: 'CLIENT_CREDENTIALS', scopes: [identity.whoamiScope] }),
    ];

    // AWS MCP Server（2LO）: Gateway が実行ロールで SigV4 署名する（設計書 4-8、C39〜C43）。
    // ツールは作成時の同期に任せる（IAM の署名なので、利用者のトークンは要らない）。
    // 署名のサービス名は文書で確かめていないので、gekko:awsMcpService で変えられる
    const awsTarget = new agentcore.CfnGatewayTarget(this, 'aws', {
      gatewayIdentifier: mcp.attrGatewayIdentifier,
      name: 'aws',
      targetConfiguration: { mcp: { mcpServer: { endpoint: `https://aws-mcp.${cfg.awsMcpRegion}.api.aws/mcp` } } },
      credentialProviderConfigurations: [{
        credentialProviderType: 'GATEWAY_IAM_ROLE',
        credentialProvider: { iamCredentialProvider: { service: cfg.awsMcpService, region: cfg.awsMcpRegion } },
      }],
    });
    targets.push(awsTarget);

    const actions = (target: string, toolNames: string[]) =>
      toolNames.map((t) => `AgentCore::Action::"${target}___${t}"`).join(', ');
    const whoamiTargets = ['whoami-obo', 'whoami-ctx', 'whoami-2lo'];
    const gw = `AgentCore::Gateway::"${mcp.attrGatewayArn}"`;
    const policies: Record<string, string> = {
      // 全員に whoami と danger を許す。danger は次の forbid で止まる（forbid は permit より強い。C8）
      permit_whoami: `permit(principal is AgentCore::OAuthUser, action in [${whoamiTargets.map((t) => actions(t, ['whoami', 'danger'])).join(', ')}], resource == ${gw});`,
      forbid_danger: `forbid(principal, action in [${whoamiTargets.map((t) => actions(t, ['danger'])).join(', ')}], resource == ${gw});`,
      // 開発者 A だけに restricted を許す（C9）
      permit_restricted_a: `permit(principal is AgentCore::OAuthUser, action in [${whoamiTargets.map((t) => actions(t, ['restricted'])).join(', ')}], resource == ${gw}) when { principal.hasTag("username") && principal.getTag("username") == "${cfg.users[0]}" };`,
      // AWS MCP Server: 参照に使うツールだけを全員に許す（C39）
      permit_aws: `permit(principal is AgentCore::OAuthUser, action in [${actions('aws', AWS_MCP_TOOLS)}], resource == ${gw});`,
    };
    if (cfg.forbidAwsRunScript) {
      // C42: 汎用のツールを、ツールごと止められるか
      policies.forbid_aws_run_script = `forbid(principal, action in [${actions('aws', ['aws___run_script'])}], resource == ${gw});`;
    }

    // ---------------- 3LO（GitHub）と Consent portal: 管理者が GitHub の credential provider を作ったときだけ ----------------
    if (cfg.githubProvider) {
      // ポータルの IdP は Cognito。ポータル用のアプリクライアント（シークレットつき、openid）を credential provider に登録する（設計書 4-9、S43）
      const portalClient = new cognito.UserPoolClient(this, 'PortalClient', {
        userPool: identity.userPool,
        userPoolClientName: 'consent-portal',
        generateSecret: true,
        authFlows: {},
        oAuth: {
          flows: { authorizationCodeGrant: true },
          // ポータルは IdP のアクセストークンを Gateway の Authorizer に照らして確かめるので、gateway/invoke も要る（C36）
          scopes: [cognito.OAuthScope.OPENID, cognito.OAuthScope.custom(identity.gatewayScope)],
          // ポータルの URL は作るまで分からない。下の PortalCallback が <portalUrl>/callback に置き換える
          callbackUrls: ['https://localhost/consent-portal-placeholder'],
        },
      });
      new cognito.CfnManagedLoginBranding(this, 'PortalBranding', {
        userPoolId: identity.userPool.userPoolId, clientId: portalClient.userPoolClientId, useCognitoProvidedValues: true,
      });
      const portalIdp = customProvider('PortalIdp', portalClient.userPoolClientId, portalClient.userPoolClientSecret.unsafeUnwrap());

      const portalRole = new iam.Role(this, 'PortalRole', {
        assumedBy: new iam.ServicePrincipal('bedrock-agentcore.amazonaws.com', { conditions: {
          StringEquals: { 'aws:SourceAccount': this.account },
          ArnLike: { 'aws:SourceArn': `arn:aws:bedrock-agentcore:${this.region}:${this.account}:consent-portal/*` },
        } }),
        description: 'Execution role of the gekko18 consent portal',
      });
      portalRole.addToPolicy(new iam.PolicyStatement({
        actions: ['bedrock-agentcore:GetGateway', 'bedrock-agentcore:GetGatewayTarget', 'bedrock-agentcore:ListGatewayTargets'],
        resources: [mcp.attrGatewayArn],
      }));
      portalRole.addToPolicy(new iam.PolicyStatement({
        actions: ['bedrock-agentcore:GetOauth2CredentialProvider', 'bedrock-agentcore:ListOauth2CredentialProviders'],
        resources: [
          `arn:aws:bedrock-agentcore:${this.region}:${this.account}:token-vault/default/oauth2credentialprovider/*`,
          `arn:aws:bedrock-agentcore:${this.region}:${this.account}:token-vault/default`,
        ],
      }));
      portalRole.addToPolicy(new iam.PolicyStatement({
        actions: ['bedrock-agentcore:CompleteResourceTokenAuth', 'bedrock-agentcore:GetResourceOauth2Token',
          'bedrock-agentcore:GetWorkloadAccessTokenForJWT'],
        resources: ['*'],
      }));
      portalRole.addToPolicy(new iam.PolicyStatement({
        actions: ['secretsmanager:GetSecretValue'],
        resources: [`arn:aws:secretsmanager:${this.region}:${this.account}:secret:bedrock-agentcore-identity!default/oauth2/*`],
        conditions: { StringEquals: { 'aws:ResourceTag/aws:secretsmanager:owningService': 'bedrock-agentcore-identity' } },
      }));

      const portal = new agentcore.CfnConsentPortal(this, 'ConsentPortal', {
        name: `${cfg.prefix}-consent`,
        description: 'Developers grant GitHub access to their AI here (3LO)',
        executionRoleArn: portalRole.roleArn,
        idpConfig: { credentialProviderArn: portalIdp.attrCredentialProviderArn, scopes: ['openid', identity.gatewayScope] },
        sources: [{ identifier: mcp.attrGatewayIdentifier, type: 'agentcore-gateway' }],
      });
      portal.node.addDependency(portalRole);

      // ポータルの callback を、ポータル用クライアントに登録する。UpdateUserPoolClient は渡さなかった項目を既定に戻すので、
      // 上の PortalClient と同じ値をすべて渡す。PortalClient を CloudFormation で変えると callback が placeholder に戻るので、
      // そのときはこのリソースも作り直す（id を変える）
      new cr.AwsCustomResource(this, 'PortalCallback2', {
        onUpdate: {
          service: 'CognitoIdentityServiceProvider',
          action: 'updateUserPoolClient',
          parameters: {
            UserPoolId: identity.userPool.userPoolId,
            ClientId: portalClient.userPoolClientId,
            ClientName: 'consent-portal',
            AllowedOAuthFlowsUserPoolClient: true,
            AllowedOAuthFlows: ['code'],
            AllowedOAuthScopes: ['openid', identity.gatewayScope],
            SupportedIdentityProviders: ['COGNITO'],
            CallbackURLs: [`${portal.attrPortalUrl}/callback`],
          },
          physicalResourceId: cr.PhysicalResourceId.of(`${cfg.prefix}-portal-callback`),
        },
        policy: cr.AwsCustomResourcePolicy.fromSdkCalls({ resources: [identity.userPool.userPoolArn] }),
        installLatestAwsSdk: false,
      });

      // provider は名前で参照する。Client ID と secret は、コンソールで作るときに AgentCore のシークレットにだけ入る
      // 3LO の target は、作るときに GitHub からツールの定義を取り込めないので、ここに書く。引数を書かないと、
      // AI は引数を付けずに呼ぶ（C25）。項目は GitHub の MCP サーバーの定義に合わせる
      const str = (description: string) => ({ type: 'string', description });
      const githubSchemas: Record<string, object> = {
        create_pull_request: {
          type: 'object',
          properties: {
            // リモートの GitHub の MCP サーバー（MCP 2026-07-28）は、owner をヘッダー Mcp-Param-owner でも求め、
            // なければ HTTP 400（-32020）を返す。x-mcp-header で、ヘッダーに写す項目だと示す（C25）
            owner: { ...str('Repository owner'), 'x-mcp-header': 'owner' },
            repo: { ...str('Repository name'), 'x-mcp-header': 'repo' },
            title: str('PR title'),
            head: str('Branch containing changes'), base: str('Branch to merge into'), body: str('PR description'),
            draft: { type: 'boolean', description: 'Create as draft PR' },
          },
          required: ['owner', 'repo', 'title', 'head', 'base'],
        },
      };
      const ghProviderArn = `arn:aws:bedrock-agentcore:${this.region}:${this.account}:token-vault/default/oauth2credentialprovider/${cfg.githubProvider}`;
      targets.push(new agentcore.CfnGatewayTarget(this, 'github', {
        gatewayIdentifier: mcp.attrGatewayIdentifier,
        name: 'github',
        targetConfiguration: { mcp: { mcpServer: {
          endpoint: 'https://api.githubcopilot.com/mcp/',
          mcpToolSchema: { inlinePayload: JSON.stringify({ tools: cfg.githubTools.map((name) => ({
            name, description: `GitHub ${name}`, inputSchema: githubSchemas[name] ?? { type: 'object' } })) }) },
        } } },
        credentialProviderConfigurations: [{ credentialProviderType: 'OAUTH', credentialProvider: { oauthCredentialProvider: {
          providerArn: ghProviderArn,
          grantType: 'AUTHORIZATION_CODE',
          // 同意の後、GitHub は開発者をポータルに戻し、ポータルが結び付ける（S43。文書の指定どおりの URL）
          defaultReturnUrl: `${portal.attrPortalUrl}/connect/callback`,
          // PR の作成（C25）に repo が要る。GitHub の MCP サーバーは、public_repo では HTTP 403 を返す。
          // repo は非公開のリポジトリにも及ぶ。リポジトリ単位で絞るには GitHub App にする
          scopes: ['read:user', 'repo'],
        } } }],
      }));
      // 読むだけのツールは条件なしで許す。ほかは書き込むものとみなし、許可したリポジトリの引数のときだけ許す（設計書 9 章、C52）。
      // 引数に owner と repo がないツールは、作成時の Cedar の検査で失敗する
      const readOnly = cfg.githubTools.filter((t) => GITHUB_READ_TOOLS.includes(t));
      const writing = cfg.githubTools.filter((t) => !GITHUB_READ_TOOLS.includes(t));
      if (readOnly.length) {
        policies.permit_github = `permit(principal is AgentCore::OAuthUser, action in [${actions('github', readOnly)}], resource == ${gw});`;
      }
      if (writing.length && cfg.githubRepos.length) {
        const repos = cfg.githubRepos.map((r) => {
          const [owner, repo] = r.split('/');
          if (!owner || !repo) throw new Error(`gekko:githubRepos must be owner/repo: ${r}`);
          return `(context.input.owner == "${owner}" && context.input.repo == "${repo}")`;
        });
        for (const t of writing) {
          policies[`permit_github_${t}`] = `permit(principal is AgentCore::OAuthUser, action == ${actions('github', [t])}, resource == ${gw}) when { ${repos.join(' || ')} };`;
        }
      }
      new CfnOutput(this, 'ConsentPortalUrl', { value: portal.attrPortalUrl, description: '開発者が GitHub に前もって同意するページ（C14）' });
      acknowledge(portalRole, [
        { id: 'AwsSolutions-IAM5', reason: 'Consent portal の実行ロールは、文書の指定どおり Identity の API とトークン保管庫を * や接頭辞で許す' },
      ]);
    }

    // 作成時の Cedar の解析は、条件のない permit（Overly Permissive）と、必ず拒否する forbid（Overly Restrictive）を
    // 誤りとして拒む。この 2 つは意図どおりなので、解析の指摘を無視する。条件付きの permit は解析を残す。
    // AWS MCP Server のツールは同期で決まり、作成時のスキーマに載らないことがあるので、これも解析の指摘を無視する。
    const unconditional = new Set(['permit_whoami', 'forbid_danger', 'permit_github', 'permit_aws', 'forbid_aws_run_script']);
    for (const [name, statement] of Object.entries(policies)) {
      const p = new agentcore.CfnPolicy(this, `Policy_${name}`, {
        policyEngineId: engine.attrPolicyEngineId,
        name,
        definition: { cedar: { statement } },
        validationMode: unconditional.has(name) ? 'IGNORE_ALL_FINDINGS' : 'FAIL_ON_ANY_FINDINGS',
      });
      targets.forEach((t) => p.addResourceDependency(t));
    }
    restrictToOwnTokens('Mcp', mcp);
    deliverLogs('Mcp', mcp);

    // VM は起動時にこれを読む（スタック間の参照を作らないため）
    new ssm.StringParameter(this, 'InferenceUrl', { parameterName: `${cfg.paramPrefix}/gateway/inference-url`, stringValue: inference.attrGatewayUrl });
    new ssm.StringParameter(this, 'McpUrl', { parameterName: `${cfg.paramPrefix}/gateway/mcp-url`, stringValue: mcp.attrGatewayUrl });
    new CfnOutput(this, 'InferenceGatewayUrl', { value: inference.attrGatewayUrl });
    new CfnOutput(this, 'McpGatewayUrl', { value: mcp.attrGatewayUrl });

    acknowledge(role, [
      { id: 'AwsSolutions-IAM5', reason: 'Bedrock のモデルと推論プロファイル、Identity の API、AWS MCP Server の参照は資源を名前で絞れない。PoC では * にする' },
    ]);
    acknowledge(this, [
      { id: 'AwsSolutions-IAM4', reason: 'CDK が作る補助の Lambda（AwsCustomResource）の管理用ポリシー' },
      { id: 'AwsSolutions-L1', reason: 'CDK が作る補助の Lambda のランタイム' },
      { id: 'AwsSolutions-SMG4', reason: 'Cognito のクライアントの秘密は Cognito 側でしか変えられない' },
    ]);
  }
}
