import { CfnOutput, Duration, RemovalPolicy, Stack, StackProps } from 'aws-cdk-lib';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import { acknowledge } from './nag.js';
import { Construct } from 'constructs';
import { PocConfig } from './config.js';

export interface IdentityStackProps extends StackProps {
  readonly cfg: PocConfig;
}

/**
 * Cognito のユーザープール（Essentials）。PoC では MFA を付けない（トークンが出ることを確かめる段階のため）。
 * - リソースサーバー gateway（スコープ invoke）: Gateway を呼ぶトークンに要る。Gateway の受け入れ条件。
 * - リソースサーバー whoami（スコープ read）: 検証用 MCP サーバー宛て。OBO の交換で求める。
 * 開発者の web クライアントは、CloudFront の URL が要るので devenv スタックで作る。
 */
export class IdentityStack extends Stack {
  readonly userPool: cognito.UserPool;
  readonly domainUrl: string;
  readonly discoveryUrl: string;
  readonly gatewayScope: string;
  readonly whoamiScope: string;
  readonly gatewayResource: cognito.UserPoolResourceServer;
  readonly whoamiResource: cognito.UserPoolResourceServer;
  readonly exchangeClient: cognito.UserPoolClient;
  readonly m2mClient: cognito.UserPoolClient;

  constructor(scope: Construct, id: string, props: IdentityStackProps) {
    super(scope, id, props);
    const { cfg } = props;

    this.userPool = new cognito.UserPool(this, 'Pool', {
      userPoolName: `${cfg.prefix}-users`,
      featurePlan: cognito.FeaturePlan.ESSENTIALS, // トークン交換に要る
      selfSignUpEnabled: false,
      signInAliases: { username: true },
      mfa: cognito.Mfa.OFF,
      removalPolicy: RemovalPolicy.DESTROY,
    });
    const domain = this.userPool.addDomain('Domain', {
      cognitoDomain: { domainPrefix: `${cfg.prefix}-${this.account}` },
      managedLoginVersion: cognito.ManagedLoginVersion.NEWER_MANAGED_LOGIN,
    });
    this.domainUrl = domain.baseUrl();
    this.discoveryUrl = `https://cognito-idp.${this.region}.amazonaws.com/${this.userPool.userPoolId}/.well-known/openid-configuration`;

    const invoke = new cognito.ResourceServerScope({ scopeName: 'invoke', scopeDescription: 'Call the AgentCore gateways' });
    this.gatewayResource = this.userPool.addResourceServer('GatewayRs', { identifier: 'gateway', scopes: [invoke] });
    const read = new cognito.ResourceServerScope({ scopeName: 'read', scopeDescription: 'Call the whoami MCP server' });
    this.whoamiResource = this.userPool.addResourceServer('WhoamiRs', { identifier: cfg.oboAudience, scopes: [read] });
    this.gatewayScope = 'gateway/invoke';
    this.whoamiScope = `${cfg.oboAudience}/read`;

    // OBO: Identity がこのクライアントで開発者のトークンを whoami 宛てに交換する。
    // actor token（M2M）を取るため client credentials も許す。
    this.exchangeClient = this.userPool.addClient('ExchangeClient', {
      userPoolClientName: 'obo-exchange',
      generateSecret: true,
      authFlows: {},
      oAuth: {
        flows: { clientCredentials: true },
        scopes: [cognito.OAuthScope.resourceServer(this.whoamiResource, read)],
      },
      accessTokenValidity: Duration.minutes(60),
    });
    (this.exchangeClient.node.defaultChild as cognito.CfnUserPoolClient).explicitAuthFlows = [
      'ALLOW_TOKEN_EXCHANGE_IMPERSONATION',
      'ALLOW_TOKEN_EXCHANGE_DELEGATION',
      'ALLOW_REFRESH_TOKEN_AUTH',
    ];
    // 手元の CloudFormation のスキーマが古く、トークン交換のフローを知らない（Cognito の文書には載っている）
    acknowledge(this.exchangeClient, [{ id: 'CloudFormation-Validate::W3030', reason: 'ALLOW_TOKEN_EXCHANGE_* は Cognito の文書にある値' }]);

    // 2LO（主体なし）と「2LO と利用者の文脈」で使うサービスのトークン
    this.m2mClient = this.userPool.addClient('M2mClient', {
      userPoolClientName: 'm2m',
      generateSecret: true,
      authFlows: {},
      oAuth: {
        flows: { clientCredentials: true },
        scopes: [cognito.OAuthScope.resourceServer(this.whoamiResource, read)],
      },
    });

    new CfnOutput(this, 'UserPoolId', { value: this.userPool.userPoolId });
    new CfnOutput(this, 'CognitoDomain', { value: this.domainUrl });

    acknowledge(this, [
      { id: 'AwsSolutions-COG1', reason: 'PoC の利用者はスクリプトで作り、パスワードは Secrets Manager に置く' },
      { id: 'AwsSolutions-COG2', reason: 'PoC では MFA を付けない（トークンの発行を確かめる段階）。本番の前に戻す' },
      { id: 'AwsSolutions-COG8', reason: 'Plus プランは PoC では使わない。トークン交換は Essentials で足りる' },
      { id: 'AwsSolutions-COG3', reason: 'Threat Protection は Plus プランが要る。PoC では使わない' },
      { id: 'AwsSolutions-IAM4', reason: 'CDK が作る補助の Lambda（クライアントの秘密の取得）' },
      { id: 'AwsSolutions-L1', reason: 'CDK が作る補助の Lambda のランタイム' },
    ]);
  }
}
