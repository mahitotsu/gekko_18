import { CfnOutput, RemovalPolicy, Stack, StackProps } from 'aws-cdk-lib';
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

export interface GatewayStackProps extends StackProps {
  readonly cfg: PocConfig;
  readonly identity: IdentityStack;
}

/** GitHub のツールのうち、リポジトリを指さないもの。ここにないツールは、読むだけでも、許可したリポジトリにだけ許す（C52、G3）。 */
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
    const { cfg, identity } = props;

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
    if (cfg.codexModel) {
      // Codex の推論（bedrock-mantle）。モデルの一覧（Get/List）は、ターゲットの作成時に使う
      role.addToPolicy(new iam.PolicyStatement({
        sid: 'InvokeBedrockMantle',
        actions: ['bedrock-mantle:CreateInference', 'bedrock-mantle:Get*', 'bedrock-mantle:List*'],
        resources: [`arn:aws:bedrock-mantle:${this.region}:${this.account}:project/*`],
      }));
    }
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
    const inferenceTarget = (name: string, connectorId = cfg.inferenceConnector) => new agentcore.CfnGatewayTarget(this, name, {
      gatewayIdentifier: inference.attrGatewayIdentifier,
      name,
      targetConfiguration: { inference: { connector: { source: { connectorId } } } },
      credentialProviderConfigurations: [{ credentialProviderType: 'GATEWAY_IAM_ROLE' }],
    });
    const primary = inferenceTarget('bedrock-primary');
    const fallback = inferenceTarget('bedrock-fallback');
    if (cfg.codexModel) {
      // Codex: モデル名に gpt- を含む要求は、決めた 1 つのモデルに送る。予備は置かない
      const codex = inferenceTarget('bedrock-openai', cfg.codexConnector);
      codex.node.addDependency(role); // 作成時にモデルを一覧するので、上の権限が付いた後に作る
      new agentcore.CfnGatewayRule(this, 'CodexRule', {
        gatewayIdentifier: inference.attrGatewayIdentifier,
        priority: 100,
        description: 'Route every GPT request (Codex) to the one allowed OpenAI model',
        conditions: [{ matchModels: { anyOf: [{ value: '*gpt-*' }] } }],
        actions: [{ routeToTarget: { staticRoute: { targetName: 'bedrock-openai', model: cfg.codexModel } } }],
      }).addResourceDependency(codex);
    }
    // それ以外は、どのモデル名で来ても主のモデルに送り、失敗したら予備のモデル（別の推論プロファイル）に切り替える（C7）
    const rule = new agentcore.CfnGatewayRule(this, 'FallbackRule', {
      gatewayIdentifier: inference.attrGatewayIdentifier,
      priority: 1000,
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
    const customProvider = (name: string, clientId: string, clientSecret: string) =>
      new agentcore.CfnOAuth2CredentialProvider(this, name, {
        name: `${cfg.prefix}-${name.toLowerCase()}`,
        credentialProviderVendor: 'CustomOauth2',
        oauth2ProviderConfigInput: { customOauth2ProviderConfig: {
          oauthDiscovery: { discoveryUrl: identity.discoveryUrl },
          clientId, clientSecret, clientAuthenticationMethod: 'CLIENT_SECRET_BASIC',
        } },
      });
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
      // 3LO（GitHub）は 2025-11-25 から。古い版も受けると、Codex（2025-06-18 を求める）とはその版で話が決まり、承認済みでも
      // 断られる。新しい版だけにすると、Gateway が 2025-11-25 を答え、クライアントが合わせる
      protocolConfiguration: { mcp: { supportedVersions: ['2025-11-25'] } },
      policyEngineConfiguration: { arn: engine.attrPolicyEngineArn, mode: 'ENFORCE' },
    });
    // Gateway は作成時にロールの権限（GetPolicyEngine など）を確かめる。
    // L1 はロール本体にしか依存しないので、ロールのポリシー（DefaultPolicy）の後に作らせる。
    for (const g of [inference, mcp]) g.node.addDependency(role);
    const targets: agentcore.CfnGatewayTarget[] = [];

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
    const gw = `AgentCore::Gateway::"${mcp.attrGatewayArn}"`;
    const policies: Record<string, string> = {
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
      const num = (description: string) => ({ type: 'number', description });
      // リモートの GitHub の MCP サーバー（MCP 2026-07-28）は、owner をヘッダー Mcp-Param-owner でも求め、
      // なければ HTTP 400（-32020）を返す。x-mcp-header で、ヘッダーに写す項目だと示す（C25）
      const repoArgs = {
        owner: { ...str('Repository owner'), 'x-mcp-header': 'owner' },
        repo: { ...str('Repository name'), 'x-mcp-header': 'repo' },
      };
      const githubSchemas: Record<string, object> = {
        create_pull_request: {
          type: 'object',
          properties: {
            ...repoArgs,
            title: str('PR title'),
            head: str('Branch containing changes'), base: str('Branch to merge into'), body: str('PR description'),
            draft: { type: 'boolean', description: 'Create as draft PR' },
          },
          required: ['owner', 'repo', 'title', 'head', 'base'],
        },
        // 直した後に、題名と本文を今の内容に合わせる。閉じること（state）と取り込み先（base）は載せない
        update_pull_request: {
          type: 'object',
          properties: {
            ...repoArgs,
            pullNumber: num('Pull request number to update'), title: str('New title'), body: str('New description'),
          },
          required: ['owner', 'repo', 'pullNumber'],
        },
        pull_request_read: {
          type: 'object',
          properties: {
            method: {
              ...str('What to read. get_check_runs: CI results of the head commit. get_review_comments: comments on lines. '
                + 'get_reviews: reviews. get_comments: comments on the pull request'),
              enum: ['get', 'get_diff', 'get_status', 'get_files', 'get_commits', 'get_review_comments', 'get_reviews',
                'get_comments', 'get_check_runs'],
            },
            ...repoArgs,
            pullNumber: num('Pull request number'),
            page: num('Page number (min 1)'), perPage: num('Results per page (1 to 100)'),
            after: str('Cursor for the next page. Only for get_review_comments'),
          },
          required: ['method', 'owner', 'repo', 'pullNumber'],
        },
        get_job_logs: {
          type: 'object',
          properties: {
            ...repoArgs,
            job_id: num('Workflow job ID, for the log of one job'),
            run_id: num('Workflow run ID. Required with failed_only'),
            failed_only: { type: 'boolean', description: 'Get the logs of all failed jobs in run_id' },
            // VM からはログの URL を開けない（出口で断る）ので、中身を返させる
            return_content: { type: 'boolean', description: 'Always set true. Log URLs cannot be opened from this environment' },
            tail_lines: num('Number of lines from the end of the log'),
          },
          required: ['owner', 'repo', 'return_content'],
        },
      };
      // 依頼と、人が認めた例を Issue に残し、作った後の基準にする。後から弱められないように、AI には新しく作ることだけを許す。
      // コメントは誰でも書けるので、読むのは本文だけにする。どちらも、下の methods で Cedar の条件にもする（段階 5 の G11）
      // method に enum は付けない。付けると Cedar で文字列と比べられない型になり、規則の作成が失敗する
      const methods: Record<string, string> = { issue_read: 'get', issue_write: 'create' };
      githubSchemas.issue_read = {
        type: 'object',
        properties: {
          method: str('Always "get": the title and body of the issue. Other values are denied'),
          ...repoArgs, issue_number: num('Issue number'),
        },
        required: ['method', 'owner', 'repo', 'issue_number'],
      };
      githubSchemas.issue_write = {
        type: 'object',
        properties: {
          method: str('Always "create". Other values are denied: an issue cannot be changed from this environment'),
          ...repoArgs, title: str('Issue title'), body: str('Issue body'),
        },
        required: ['method', 'owner', 'repo', 'title', 'body'],
      };
      const ghProviderArn = `arn:aws:bedrock-agentcore:${this.region}:${this.account}:token-vault/default/oauth2credentialprovider/${cfg.githubProvider}`;
      targets.push(new agentcore.CfnGatewayTarget(this, 'github', {
        gatewayIdentifier: mcp.attrGatewayIdentifier,
        name: 'github',
        targetConfiguration: { mcp: { mcpServer: {
          // 既定の接続先には CI のツール（get_job_logs）がない。複数の種類にまたがるので、全部入りの接続先を使う。
          // AI に見えるのは下の定義に書いたツールだけで、Cedar も許可のないツールを断る（G3）
          endpoint: 'https://api.githubcopilot.com/mcp/x/all',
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
      // リポジトリを指さないツールは条件なしで許す。ほかは、読むだけのものも含めて、許可したリポジトリの引数のときだけ許す（C52、G3）。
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
          policies[`permit_github_${t}`] = `permit(principal is AgentCore::OAuthUser, action == ${actions('github', [t])}, resource == ${gw}) when { ${
            methods[t] ? `context.input.method == "${methods[t]}" && (${repos.join(' || ')})` : repos.join(' || ')} };`;
        }
      }
      // ランディングページの「外部サービスとの連携」から案内する URL（起動の Lambda が読む）
      new ssm.StringParameter(this, 'LandingConsentUrl', {
        parameterName: `${cfg.paramPrefix}/_landing/consent-url`,
        stringValue: portal.attrPortalUrl,
      });
      new CfnOutput(this, 'ConsentPortalUrl', { value: portal.attrPortalUrl, description: '開発者が GitHub に前もって同意するページ（C14）' });
      acknowledge(portalRole, [
        { id: 'AwsSolutions-IAM5', reason: 'Consent portal の実行ロールは、文書の指定どおり Identity の API とトークン保管庫を * や接頭辞で許す' },
      ]);
    }

    // 作成時の Cedar の解析は、条件のない permit（Overly Permissive）と、必ず拒否する forbid（Overly Restrictive）を
    // 誤りとして拒む。この 2 つは意図どおりなので、解析の指摘を無視する。条件付きの permit は解析を残す。
    // AWS MCP Server のツールは同期で決まり、作成時のスキーマに載らないことがあるので、これも解析の指摘を無視する。
    const unconditional = new Set(['permit_github', 'permit_aws', 'forbid_aws_run_script']);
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
