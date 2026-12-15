import * as path from 'node:path';
import { CfnOutput, Duration, Stack, StackProps } from 'aws-cdk-lib';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import { acknowledge } from './nag.js';
import { Construct } from 'constructs';
import { PocConfig } from './config.js';
import { IdentityStack } from './identity-stack.js';

export interface ToolsStackProps extends StackProps {
  readonly cfg: PocConfig;
  readonly identity: IdentityStack;
}

/** 検証用の MCP サーバー（whoami）、要求インターセプター、3LO の同意の戻り先。 */
export class ToolsStack extends Stack {
  readonly whoamiUrl: string;
  readonly interceptor: lambda.Function;
  /** 3LO を作るときだけ値がある。 */
  readonly consentUrl?: string;

  constructor(scope: Construct, id: string, props: ToolsStackProps) {
    super(scope, id, props);
    const { cfg, identity } = props;
    const fn = (name: string, dir: string, env: Record<string, string>) =>
      new lambda.Function(this, name, {
        runtime: lambda.Runtime.PYTHON_3_13,
        architecture: lambda.Architecture.ARM_64,
        handler: 'index.handler',
        code: lambda.Code.fromAsset(path.join(import.meta.dirname, '..', 'lambda', dir)),
        timeout: Duration.seconds(15),
        memorySize: 256,
        environment: env,
        logGroup: new logs.LogGroup(this, `${name}Logs`, { retention: logs.RetentionDays.ONE_WEEK }),
      });

    // 関数 URL は認証なしで公開する。中で JWT の署名を確かめ、その結果を返すだけで、秘密は持たない
    const whoami = fn('Whoami', 'whoami', {
      ISSUER: `https://cognito-idp.${this.region}.amazonaws.com/${identity.userPool.userPoolId}`,
    });
    const whoamiUrl = whoami.addFunctionUrl({ authType: lambda.FunctionUrlAuthType.NONE });
    this.whoamiUrl = whoamiUrl.url;

    this.interceptor = fn('Interceptor', 'interceptor', {});

    if (cfg.githubSecretName) {
      const consentFn = fn('Consent', 'consent', {
        COGNITO_DOMAIN: identity.domainUrl,
        CLIENT_ID: 'set-below',
        CLIENT_SECRET_ARN: 'set-below',
      });
      const consentUrl = consentFn.addFunctionUrl({ authType: lambda.FunctionUrlAuthType.NONE });
      const client = new cognito.UserPoolClient(this, 'ConsentClient', {
        userPool: identity.userPool,
        userPoolClientName: 'consent-return',
        generateSecret: true,
        authFlows: {},
        oAuth: {
          flows: { authorizationCodeGrant: true },
          scopes: [cognito.OAuthScope.OPENID],
          callbackUrls: [`${consentUrl.url}callback`],
        },
      });
      new cognito.CfnManagedLoginBranding(this, 'ConsentBranding', {
        userPoolId: identity.userPool.userPoolId, clientId: client.userPoolClientId, useCognitoProvidedValues: true,
      });
      const secret = new secretsmanager.Secret(this, 'ConsentClientSecret', {
        secretObjectValue: { client_secret: client.userPoolClientSecret },
      });
      secret.grantRead(consentFn);
      consentFn.addEnvironment('CLIENT_ID', client.userPoolClientId);
      consentFn.addEnvironment('CLIENT_SECRET_ARN', secret.secretArn);
      consentFn.addToRolePolicy(new iam.PolicyStatement({
        actions: ['bedrock-agentcore:CompleteResourceTokenAuth'],
        resources: ['*'],
      }));
      this.consentUrl = consentUrl.url;
      new CfnOutput(this, 'ConsentUrl', { value: consentUrl.url });
    }

    new CfnOutput(this, 'WhoamiUrl', { value: whoamiUrl.url });
    acknowledge(this, [
      { id: 'AwsSolutions-IAM4', reason: 'Lambda の基本の実行ロール（ログの書き込み）' },
      { id: 'AwsSolutions-IAM5', reason: 'CompleteResourceTokenAuth は資源を絞れない' },
      { id: 'AwsSolutions-SMG4', reason: 'Cognito のクライアントの秘密は Cognito 側でしか変えられない' },
      { id: 'AwsSolutions-L1', reason: 'CDK が作る補助の Lambda のランタイム' },
    ]);
  }
}
