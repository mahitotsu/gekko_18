import * as path from 'node:path';
import { CfnOutput, Duration, RemovalPolicy, Stack, StackProps } from 'aws-cdk-lib';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as logs from 'aws-cdk-lib/aws-logs';
import { acknowledge } from './nag.js';
import { Construct } from 'constructs';
import { PocConfig } from './config.js';
import { IdentityStack } from './identity-stack.js';

export interface ToolsStackProps extends StackProps {
  readonly cfg: PocConfig;
  readonly identity: IdentityStack;
}

/** 検証用の MCP サーバー（whoami）と、リクエストインターセプター。3LO の同意は Consent portal（gateway スタック）で受ける。 */
export class ToolsStack extends Stack {
  readonly whoamiUrl: string;
  readonly interceptor: lambda.Function;

  constructor(scope: Construct, id: string, props: ToolsStackProps) {
    super(scope, id, props);
    const { identity } = props;
    const fn = (name: string, dir: string, env: Record<string, string>) =>
      new lambda.Function(this, name, {
        runtime: lambda.Runtime.PYTHON_3_13,
        architecture: lambda.Architecture.ARM_64,
        handler: 'index.handler',
        code: lambda.Code.fromAsset(path.join(import.meta.dirname, '..', 'lambda', dir)),
        timeout: Duration.seconds(15),
        memorySize: 256,
        environment: env,
        logGroup: new logs.LogGroup(this, `${name}Logs`, { retention: logs.RetentionDays.ONE_WEEK, removalPolicy: RemovalPolicy.DESTROY }),
      });

    // 関数 URL は認証なしで公開する。中で JWT の署名を確かめ、その結果（verified）を返すだけで、秘密は持たない（C35）
    const whoami = fn('Whoami', 'whoami', {
      ISSUER: `https://cognito-idp.${this.region}.amazonaws.com/${identity.userPool.userPoolId}`,
    });
    const whoamiUrl = whoami.addFunctionUrl({ authType: lambda.FunctionUrlAuthType.NONE });
    this.whoamiUrl = whoamiUrl.url;

    this.interceptor = fn('Interceptor', 'interceptor', {});

    new CfnOutput(this, 'WhoamiUrl', { value: whoamiUrl.url });
    acknowledge(this, [
      { id: 'AwsSolutions-IAM4', reason: 'Lambda の基本の実行ロール（ログの書き込み）' },
      { id: 'AwsSolutions-L1', reason: 'CDK が作る補助の Lambda のランタイム' },
    ]);
  }
}
