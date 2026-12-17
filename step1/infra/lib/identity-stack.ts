import * as path from 'node:path';
import { CfnOutput, Duration, RemovalPolicy, Stack, StackProps } from 'aws-cdk-lib';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as events from 'aws-cdk-lib/aws-events';
import * as targets from 'aws-cdk-lib/aws-events-targets';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as logs from 'aws-cdk-lib/aws-logs';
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
 * VM の管理のうち、終了時の失効（EC2 の terminated のイベントで AdminUserGlobalSignOut）もここに置く（設計書 5 章）。
 */
export class IdentityStack extends Stack {
  readonly userPool: cognito.UserPool;
  readonly domainUrl: string;
  readonly discoveryUrl: string;
  readonly gatewayScope: string;
  readonly whoamiScope: string;
  readonly gatewayResource: cognito.UserPoolResourceServer;
  readonly whoamiResource: cognito.UserPoolResourceServer;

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

    // OBO と M2M のクライアントは Gateway スタックで作る。ここで作ると、シークレットがスタック間の Export に平文で出る

    // ---------------- VM の管理: 終了時の失効（設計書 5 章、C37） ----------------
    // 権限はこの Lambda だけに与え、VM のインスタンスロールには与えない
    const revoke = new lambda.Function(this, 'Revoke', {
      runtime: lambda.Runtime.PYTHON_3_13,
      architecture: lambda.Architecture.ARM_64,
      handler: 'index.handler',
      code: lambda.Code.fromAsset(path.join(import.meta.dirname, '..', 'lambda', 'revoke')),
      timeout: Duration.seconds(30),
      memorySize: 256,
      environment: { USER_POOL_ID: this.userPool.userPoolId, PARAM_PREFIX: cfg.paramPrefix, PROJECT_TAG: 'gekko18-poc' },
      logGroup: new logs.LogGroup(this, 'RevokeLogs', { retention: logs.RetentionDays.ONE_WEEK, removalPolicy: RemovalPolicy.DESTROY }),
    });
    revoke.addToRolePolicy(new iam.PolicyStatement({ actions: ['ec2:DescribeInstances'], resources: ['*'] }));
    revoke.addToRolePolicy(new iam.PolicyStatement({
      actions: ['ssm:GetParameter'],
      resources: [`arn:aws:ssm:${this.region}:${this.account}:parameter${cfg.paramPrefix}/*/owner-sub`],
    }));
    revoke.addToRolePolicy(new iam.PolicyStatement({
      actions: ['cognito-idp:ListUsers', 'cognito-idp:AdminUserGlobalSignOut'],
      resources: [this.userPool.userPoolArn],
    }));
    new events.Rule(this, 'VmTerminated', {
      description: 'Revoke the refresh tokens of the VM owner when a gekko18 VM is terminated',
      eventPattern: {
        source: ['aws.ec2'],
        detailType: ['EC2 Instance State-change Notification'],
        detail: { state: ['terminated'] },
      },
      targets: [new targets.LambdaFunction(revoke, { retryAttempts: 4 })],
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
      { id: 'AwsSolutions-IAM5', reason: 'DescribeInstances は資源を絞れない。owner-sub は利用者ごとのパラメーターに限る' },
    ]);
  }
}
