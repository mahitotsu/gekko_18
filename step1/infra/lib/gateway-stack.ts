import { CfnOutput, Stack, StackProps } from 'aws-cdk-lib';
import * as agentcore from 'aws-cdk-lib/aws-bedrockagentcore';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import { acknowledge } from './nag.js';
import { Construct } from 'constructs';
import { PocConfig } from './config.js';
import { IdentityStack } from './identity-stack.js';
import { NetworkStack } from './network-stack.js';
import { ToolsStack } from './tools-stack.js';

export interface GatewayStackProps extends StackProps {
  readonly cfg: PocConfig;
  readonly network: NetworkStack;
  readonly identity: IdentityStack;
  readonly tools: ToolsStack;
}

/** whoami が出すツール。ターゲットに静的に登録し、作成時の同期（トークンが要る）を避ける。 */
const WHOAMI_TOOLS = [
  { name: 'whoami', description: 'Return the identity this MCP server received.',
    inputSchema: { type: 'object', properties: { note: { type: 'string' }, user: { type: 'object' } } } },
  { name: 'danger', description: 'A tool that the policy forbids (C12).',
    inputSchema: { type: 'object', properties: { note: { type: 'string' } } } },
  { name: 'restricted', description: 'A tool only developer A may call (C25).',
    inputSchema: { type: 'object', properties: { note: { type: 'string' } } } },
];

/**
 * 推論用と MCP 用の 2 つの Gateway。受け入れは Cognito の JWT で、スコープ gateway/invoke を持つものだけ。
 * どちらも、Gateway 用の VPC endpoint を通らない呼び出しをリソースポリシーで拒否する（C3）。
 */
export class GatewayStack extends Stack {
  constructor(scope: Construct, id: string, props: GatewayStackProps) {
    super(scope, id, props);
    const { cfg, network, identity, tools } = props;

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
    tools.interceptor.grantInvoke(role);

    const authorizer = {
      customJwtAuthorizer: { discoveryUrl: identity.discoveryUrl, allowedScopes: [identity.gatewayScope] },
    };
    const vpceId = network.gatewayEndpoint.vpcEndpointId;
    const restrictToVpce = (name: string, gw: agentcore.CfnGateway) => {
      new agentcore.CfnResourcePolicy(this, `${name}Policy`, {
        resourceArn: gw.attrGatewayArn,
        policy: this.toJsonString({
          Version: '2012-10-17',
          Statement: [
            { Sid: 'AllowViaVpce', Effect: 'Allow', Principal: '*', Action: 'bedrock-agentcore:InvokeGateway',
              Resource: gw.attrGatewayArn, Condition: { StringEquals: { 'aws:SourceVpce': vpceId } } },
            { Sid: 'DenyOutsideVpce', Effect: 'Deny', Principal: '*', Action: 'bedrock-agentcore:InvokeGateway',
              Resource: gw.attrGatewayArn,
              Condition: { StringNotEquals: { 'aws:SourceVpce': vpceId }, Bool: { 'aws:ViaAWSService': 'false' } } },
          ],
        }),
      });
    };
    const deliverLogs = (name: string, gw: agentcore.CfnGateway) => {
      const group = new logs.LogGroup(this, `${name}Logs`, { retention: logs.RetentionDays.ONE_WEEK });
      const source = new logs.CfnDeliverySource(this, `${name}LogSource`, {
        name: `${cfg.prefix}-${name.toLowerCase()}`, logType: 'APPLICATION_LOGS', resourceArn: gw.attrGatewayArn,
      });
      const dest = new logs.CfnDeliveryDestination(this, `${name}LogDest`, {
        name: `${cfg.prefix}-${name.toLowerCase()}`, destinationResourceArn: group.logGroupArn,
      });
      new logs.CfnDelivery(this, `${name}LogDelivery`, {
        deliverySourceName: source.ref, deliveryDestinationArn: dest.attrArn,
      }).addResourceDependency(source);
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
    // どのモデル名で来ても主のモデルに送り、失敗したら予備のモデル（別の推論プロファイル）に切り替える（C4）
    const rule = new agentcore.CfnGatewayRule(this, 'FallbackRule', {
      gatewayIdentifier: inference.attrGatewayIdentifier,
      priority: 1,
      description: 'Route every request to the primary model and fall back to the secondary',
      actions: [{ routeToTarget: { staticRoute: {
        targetName: 'bedrock-primary', model: cfg.primaryModel,
        fallback: { targetFallback: [{ targetName: 'bedrock-fallback', model: cfg.fallbackModel }] },
      } } }],
    });
    rule.addResourceDependency(primary);
    rule.addResourceDependency(fallback);
    // 利用者（sub）ごとの制限。C26 では gekko:blockedSub に A の sub を入れて 0 にする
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
    restrictToVpce('Inference', inference);
    deliverLogs('Inference', inference);

    // ---------------- 送信側の資格情報（Identity） ----------------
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
    const oboProvider = customProvider('Obo', identity.exchangeClient.userPoolClientId,
      identity.exchangeClient.userPoolClientSecret.unsafeUnwrap(), {
        grantType: 'TOKEN_EXCHANGE',
        tokenExchangeGrantTypeConfig: cfg.oboActorToken === 'M2M'
          ? { actorTokenContent: 'M2M', actorTokenScopes: [identity.whoamiScope] }
          : { actorTokenContent: cfg.oboActorToken },
      });
    const m2mProvider = customProvider('M2m', identity.m2mClient.userPoolClientId,
      identity.m2mClient.userPoolClientSecret.unsafeUnwrap());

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
    const targets = [
      // OBO: 開発者の JWT を whoami 宛てに交換する（C6、C7）
      whoamiTarget('whoami-obo', {
        providerArn: oboProvider.attrCredentialProviderArn,
        grantType: 'TOKEN_EXCHANGE',
        scopes: [identity.whoamiScope],
        customParameters: {
          subject_token_type: 'urn:ietf:params:oauth:token-type:access_token',
          audience: cfg.oboAudience,
        },
      }),
      // 2LO と利用者の文脈: サービスのトークンに、インターセプターが利用者を足す（C10）
      whoamiTarget('whoami-ctx', { providerArn: m2mProvider.attrCredentialProviderArn, grantType: 'CLIENT_CREDENTIALS', scopes: [identity.whoamiScope] }),
      // 2LO: サービスのトークンだけ（C11、対照）
      whoamiTarget('whoami-2lo', { providerArn: m2mProvider.attrCredentialProviderArn, grantType: 'CLIENT_CREDENTIALS', scopes: [identity.whoamiScope] }),
    ];

    const actions = (target: string, toolNames: string[]) =>
      toolNames.map((t) => `AgentCore::Action::"${target}___${t}"`).join(', ');
    const whoamiTargets = ['whoami-obo', 'whoami-ctx', 'whoami-2lo'];
    const gw = `AgentCore::Gateway::"${mcp.attrGatewayArn}"`;
    const policies: Record<string, string> = {
      // 全員に whoami と danger を許す。danger は次の forbid で止まる（forbid は permit より強い。C12）
      permit_whoami: `permit(principal is AgentCore::OAuthUser, action in [${whoamiTargets.map((t) => actions(t, ['whoami', 'danger'])).join(', ')}], resource == ${gw});`,
      forbid_danger: `forbid(principal, action in [${whoamiTargets.map((t) => actions(t, ['danger'])).join(', ')}], resource == ${gw});`,
      // 開発者 A だけに restricted を許す（C25）
      permit_restricted_a: `permit(principal is AgentCore::OAuthUser, action in [${whoamiTargets.map((t) => actions(t, ['restricted'])).join(', ')}], resource == ${gw}) when { principal.hasTag("username") && principal.getTag("username") == "${cfg.users[0]}" };`,
    };

    // ---------------- 3LO（GitHub）: Secrets Manager に OAuth アプリの値があるときだけ ----------------
    if (cfg.githubSecretName && tools.consentUrl) {
      const gh = secretsmanager.Secret.fromSecretNameV2(this, 'GithubApp', cfg.githubSecretName);
      const ghProvider = new agentcore.CfnOAuth2CredentialProvider(this, 'Github', {
        name: `${cfg.prefix}-github`,
        credentialProviderVendor: 'GithubOauth2',
        oauth2ProviderConfigInput: { githubOauth2ProviderConfig: {
          clientId: gh.secretValueFromJson('client_id').unsafeUnwrap(),
          clientSecret: gh.secretValueFromJson('client_secret').unsafeUnwrap(),
        } },
      });
      targets.push(new agentcore.CfnGatewayTarget(this, 'github', {
        gatewayIdentifier: mcp.attrGatewayIdentifier,
        name: 'github',
        targetConfiguration: { mcp: { mcpServer: {
          endpoint: 'https://api.githubcopilot.com/mcp/',
          mcpToolSchema: { inlinePayload: JSON.stringify({ tools: cfg.githubTools.map((name) => ({
            name, description: `GitHub ${name}`, inputSchema: { type: 'object' } })) }) },
        } } },
        credentialProviderConfigurations: [{ credentialProviderType: 'OAUTH', credentialProvider: { oauthCredentialProvider: {
          providerArn: ghProvider.attrCredentialProviderArn,
          grantType: 'AUTHORIZATION_CODE',
          defaultReturnUrl: tools.consentUrl,
          scopes: ['read:user'],
        } } }],
      }));
      policies.permit_github = `permit(principal is AgentCore::OAuthUser, action in [${actions('github', cfg.githubTools)}], resource == ${gw});`;
      new CfnOutput(this, 'GithubCallbackUrl', { value: ghProvider.attrCallbackUrl, description: 'GitHub の OAuth アプリに登録する callback URL' });
    }

    // 作成時の Cedar の解析は、条件のない permit（Overly Permissive）と、必ず拒否する forbid（Overly Restrictive）を
    // 誤りとして拒む。この 2 つは意図どおりなので、解析の指摘を無視する。条件付きの permit は解析を残す。
    const unconditional = new Set(['permit_whoami', 'forbid_danger', 'permit_github']);
    for (const [name, statement] of Object.entries(policies)) {
      const p = new agentcore.CfnPolicy(this, `Policy_${name}`, {
        policyEngineId: engine.attrPolicyEngineId,
        name,
        definition: { cedar: { statement } },
        validationMode: unconditional.has(name) ? 'IGNORE_ALL_FINDINGS' : 'FAIL_ON_ANY_FINDINGS',
      });
      targets.forEach((t) => p.addResourceDependency(t));
    }
    restrictToVpce('Mcp', mcp);
    deliverLogs('Mcp', mcp);

    // VM は起動時にこれを読む（スタック間の参照を作らないため）
    new ssm.StringParameter(this, 'InferenceUrl', { parameterName: `${cfg.paramPrefix}/gateway/inference-url`, stringValue: inference.attrGatewayUrl });
    new ssm.StringParameter(this, 'McpUrl', { parameterName: `${cfg.paramPrefix}/gateway/mcp-url`, stringValue: mcp.attrGatewayUrl });
    new CfnOutput(this, 'InferenceGatewayUrl', { value: inference.attrGatewayUrl });
    new CfnOutput(this, 'McpGatewayUrl', { value: mcp.attrGatewayUrl });

    acknowledge(role, [
      { id: 'AwsSolutions-IAM5', reason: 'Bedrock のモデルと推論プロファイル、Identity の API は資源を名前で絞れない。PoC では * にする' },
    ]);
  }
}
