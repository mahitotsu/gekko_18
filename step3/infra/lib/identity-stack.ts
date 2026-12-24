import * as path from 'node:path';
import { CfnOutput, Duration, RemovalPolicy, Stack, StackProps } from 'aws-cdk-lib';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as events from 'aws-cdk-lib/aws-events';
import * as targets from 'aws-cdk-lib/aws-events-targets';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as route53 from 'aws-cdk-lib/aws-route53';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import { acknowledge } from './nag.js';
import { Construct } from 'constructs';
import { PocConfig } from './config.js';
import { proxyRecordWrite } from './proxy-record.js';

export interface IdentityStackProps extends StackProps {
  readonly cfg: PocConfig;
}

/**
 * Cognito のユーザープール（Essentials）。PoC では MFA を付けない（トークンが出ることを確かめる段階のため）。
 * - リソースサーバー gateway（スコープ invoke）: Gateway を呼ぶトークンに要る。Gateway の受け入れ条件。
 * 開発者の web クライアントは、登録用の Lambda（Users スタック）が 1 人ずつ作る。
 * VM の終了時の Lambda（EC2 の terminated のイベントで、トークンの失効と、最後の VM なら proxy の停止）もここに置く（設計書 5 章）。
 */
export class IdentityStack extends Stack {
  readonly userPool: cognito.UserPool;
  readonly domainUrl: string;
  readonly discoveryUrl: string;
  readonly gatewayScope: string;
  /** サインイン画面のスタイル。1 プールに 20 個までなので、全員で共有する。 */
  readonly brandingId: string;
  readonly gatewayResource: cognito.UserPoolResourceServer;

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
    this.gatewayScope = 'gateway/invoke';

    // ---------------- 終了時の Lambda: 失効（設計書 5 章、C37）と、最後の VM なら proxy の停止 ----------------
    // 権限はこの Lambda だけに与え、VM のインスタンスロールには与えない
    const zone = route53.HostedZone.fromLookup(this, 'Zone', { domainName: cfg.hostedZone });
    const revoke = new lambda.Function(this, 'Revoke', {
      runtime: lambda.Runtime.PYTHON_3_13,
      architecture: lambda.Architecture.ARM_64,
      handler: 'index.handler',
      code: lambda.Code.fromAsset(path.join(import.meta.dirname, '..', 'lambda', 'revoke')),
      timeout: Duration.seconds(30),
      memorySize: 256,
      environment: {
        USER_POOL_ID: this.userPool.userPoolId, PARAM_PREFIX: cfg.paramPrefix, PROJECT_TAG: 'gekko18-poc',
        ZONE_ID: zone.hostedZoneId, PROXY_NAME: cfg.proxyName,
      },
      logGroup: new logs.LogGroup(this, 'RevokeLogs', { retention: logs.RetentionDays.ONE_WEEK, removalPolicy: RemovalPolicy.DESTROY }),
    });
    revoke.addToRolePolicy(new iam.PolicyStatement({ actions: ['ec2:DescribeInstances'], resources: ['*'] }));
    revoke.addToRolePolicy(new iam.PolicyStatement({
      actions: ['ssm:GetParameter'],
      resources: [`arn:aws:ssm:${this.region}:${this.account}:parameter${cfg.paramPrefix}/users/*/owner-sub`],
    }));
    revoke.addToRolePolicy(new iam.PolicyStatement({
      actions: ['cognito-idp:ListUsers', 'cognito-idp:AdminUserGlobalSignOut'],
      resources: [this.userPool.userPoolArn],
    }));
    // proxy の EC2 はタグで探して止める（Front スタックを参照しない）。名前は、proxy の A レコードだけを書き換えられる
    revoke.addToRolePolicy(new iam.PolicyStatement({
      actions: ['ec2:StopInstances'], resources: [`arn:aws:ec2:${this.region}:${this.account}:instance/*`],
      conditions: { StringEquals: { 'aws:ResourceTag/project': 'gekko18-poc', 'aws:ResourceTag/gekko18-role': 'proxy' } },
    }));
    revoke.addToRolePolicy(proxyRecordWrite(zone, cfg.proxyName));
    new events.Rule(this, 'VmTerminated', {
      description: 'Revoke the refresh tokens of the VM owner, and stop the proxy after the last gekko18 VM',
      eventPattern: {
        source: ['aws.ec2'],
        detailType: ['EC2 Instance State-change Notification'],
        detail: { state: ['terminated'] },
      },
      targets: [new targets.LambdaFunction(revoke, { retryAttempts: 4 })],
    });

    // ---------------- Web サイトのサインイン ----------------
    // 公開クライアント。Web function は、利用者を決めるのに ID トークンを 1 度使うだけで、トークンを持ち続けない
    const landingUrl = `https://${cfg.domain}`;
    const landingClient = new cognito.UserPoolClient(this, 'LandingClient', {
      userPool: this.userPool,
      userPoolClientName: 'landing',
      generateSecret: false,
      authFlows: {},
      oAuth: {
        flows: { authorizationCodeGrant: true },
        scopes: [cognito.OAuthScope.OPENID],
        callbackUrls: [`${landingUrl}/callback`],
        logoutUrls: [`${landingUrl}/`],
      },
      idTokenValidity: Duration.minutes(5),
      accessTokenValidity: Duration.minutes(5),
      refreshTokenValidity: Duration.hours(1),
    });
    // このスタイルは、開発者の web クライアントも共有する（登録用の Lambda が割り当てる）
    const branding = new cognito.CfnManagedLoginBranding(this, 'LandingBranding', {
      userPoolId: this.userPool.userPoolId, clientId: landingClient.userPoolClientId, useCognitoProvidedValues: true,
    });
    this.brandingId = branding.attrManagedLoginBrandingId;
    new ssm.StringParameter(this, 'LandingConfig', {
      parameterName: `${cfg.paramPrefix}/_landing/config`,
      stringValue: this.toJsonString({
        client_id: landingClient.userPoolClientId,
        cognito_domain: this.domainUrl,
        user_pool_id: this.userPool.userPoolId,
        region: this.region,
      }),
    });

    new CfnOutput(this, 'UserPoolId', { value: this.userPool.userPoolId });
    new CfnOutput(this, 'CognitoDomain', { value: this.domainUrl });

    acknowledge(this, [
      { id: 'AwsSolutions-COG1', reason: 'PoC の利用者はスクリプトで作り、パスワードは検証の担当者が入力する' },
      { id: 'AwsSolutions-COG2', reason: 'PoC では MFA を付けない（トークンの発行を確かめる段階）。本番の前に戻す' },
      { id: 'AwsSolutions-COG8', reason: 'Plus プランは PoC では使わない。トークン交換は Essentials で足りる' },
      { id: 'AwsSolutions-COG3', reason: 'Threat Protection は Plus プランが要る。PoC では使わない' },
      { id: 'AwsSolutions-IAM4', reason: 'CDK が作る補助の Lambda（クライアントの秘密の取得）' },
      { id: 'AwsSolutions-L1', reason: 'CDK が作る補助の Lambda のランタイム' },
      { id: 'AwsSolutions-IAM5', reason: 'DescribeInstances は資源を絞れない。owner-sub は利用者ごとのパラメーターに限る' },
    ]);
  }
}
