import { CfnOutput, Duration, Stack, StackProps } from 'aws-cdk-lib';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import { acknowledge } from './nag.js';
import { Construct } from 'constructs';
import { PocConfig } from './config.js';
import { IdentityStack } from './identity-stack.js';
import { NetworkStack } from './network-stack.js';
import { VM_AMI_PARAM } from './image-stack.js';

export interface DevEnvStackProps extends StackProps {
  readonly cfg: PocConfig;
  /** Cognito のユーザー名。VM の所有者。 */
  readonly user: string;
  readonly network: NetworkStack;
  readonly identity: IdentityStack;
}

/**
 * 開発者 1 人分の環境: VM の起動テンプレート、Cognito の web クライアント、VM が読む設定。
 * VM は起動の Lambda（Front スタック）が起動する。入口の CloudFront と中継も Front スタックにある。
 * VM は起動時に SSM の設定を読み、bootstrap.sh で中身を作る（vm/ を見よ）。
 */
export class DevEnvStack extends Stack {
  constructor(scope: Construct, id: string, props: DevEnvStackProps) {
    super(scope, id, props);
    const { cfg, user, network, identity } = props;
    const base = network.users[user];
    const paramName = `${cfg.paramPrefix}/${user}/config`;
    // 所有者の sub。scripts/create-test-users.sh が利用者を作るときに書く（CloudFormation の管理外）
    const ownerSubParam = `${cfg.paramPrefix}/${user}/owner-sub`;

    // 受信は中継の nginx からだけ。同じグループどうしも許さない（VM どうしの通信を禁じる。C21）。
    // 送信はプロトコルとポートだけで絞り、宛先は絞らない（設計書 4-5、6 章）
    const sg = new ec2.SecurityGroup(this, 'VmSg', { vpc: network.vpc, allowAllOutbound: false, description: `VM of ${user}` });
    sg.addIngressRule(network.relaySg, ec2.Port.tcp(80), 'Relay nginx');
    // 開発者の入口。共通の CloudFront（Front スタック）が受け、中継が Host でこの VM に渡す（設計書 4-2）
    const siteUrl = `https://${user}.${cfg.domain}`;
    sg.addEgressRule(ec2.Peer.anyIpv4(), ec2.Port.tcp(443), 'HTTPS to anywhere');
    sg.addEgressRule(ec2.Peer.ipv4(network.vpc.vpcCidrBlock), ec2.Port.tcp(2049), 'EFS');

    // VM は、起動の Lambda がこの起動テンプレートから起動する（段階 2 の計画 2-1）。このスタックは EC2 を持たない。
    // サブネット、SG、公開 IP は、起動の Lambda がネットワークインターフェイスで渡す（SSM の launch を見よ）
    const userData = ec2.UserData.forLinux();
    const template = new ec2.LaunchTemplate(this, 'VmTemplate', {
      launchTemplateName: `${cfg.prefix}-${user}`,
      instanceType: new ec2.InstanceType(cfg.instanceType),
      // 焼いた AMI は、Image Builder が SSM に書いた ID を起動のたびに読む。plain は焼いていない AL2023 で、bootstrap.sh が bake.sh も動かす
      machineImage: cfg.vmImage === 'baked'
        ? ec2.MachineImage.resolveSsmParameterAtLaunch(VM_AMI_PARAM)
        : ec2.MachineImage.latestAmazonLinux2023(),
      role: base.role,
      userData,
      blockDevices: [{ deviceName: '/dev/xvda', volume: ec2.BlockDeviceVolume.ebs(30, { encrypted: true, volumeType: ec2.EbsDeviceVolumeType.GP3 }) }],
      // VM の中からの shutdown は終了（terminate）にする。code-server が止まると VM を消す（設計書 4-3）
      instanceInitiatedShutdownBehavior: ec2.InstanceInitiatedShutdownBehavior.TERMINATE,
      // IMDSv2 を必須にし、ホップ数を 1 にする。VM の上のプロセスは IMDS からロールの認証情報を読める
      // （設計書 6 章の 5 行目、C31）ので、ロールは最小にする
      requireImdsv2: true,
      httpPutResponseHopLimit: 1,
      // 高負荷が続いたときの追加課金を避ける（unlimited にしない）
      cpuCredits: ec2.CpuCredits.STANDARD,
      // 1 回限りのスポット。回収されたら終了する。作業領域は EFS に残り、次の起動で戻る
      ...(cfg.spot ? { spotOptions: { requestType: ec2.SpotRequestType.ONE_TIME, interruptionBehavior: ec2.SpotInstanceInterruption.TERMINATE } } : {}),
    });
    userData.addCommands(
      // 起動時に site_url を設定に書くので、入口の URL が変わったら版を変える
      `# site: ${siteUrl}`,
      'set -euxo pipefail',
      'install -d -m 700 /opt/gekko',
      `for i in $(seq 1 60); do aws s3 cp --recursive --region ${this.region} s3://${network.artifactBucket.bucketName}/vm/ /opt/gekko/vm/ && break; sleep 10; done`,
      'test -f /opt/gekko/vm/bootstrap.sh',
      `GEKKO_USER=${user} GEKKO_REGION=${this.region} GEKKO_PARAM=${paramName} GEKKO_OWNER_SUB_PARAM=${ownerSubParam} ` +
        `GEKKO_GATEWAY_PARAMS=${cfg.paramPrefix}/gateway ` +
        `GEKKO_BUCKET=${network.artifactBucket.bucketName} bash /opt/gekko/vm/bootstrap.sh > /var/log/gekko-bootstrap.log 2>&1`,
    );
    // 起動の Lambda が読む、起動に要る値
    new ssm.StringParameter(this, 'Launch', {
      parameterName: `${cfg.paramPrefix}/${user}/launch`,
      stringValue: this.toJsonString({
        template_id: template.launchTemplateId,
        subnet_id: network.vpc.publicSubnets[0].subnetId,
        sg_id: sg.securityGroupId,
      }),
    });

    // 開発者の web クライアント。トークンプロキシが、サインイン（認可コードと PKCE）と取り直し（リフレッシュ）に使う。
    // 公開クライアントにして、秘密を持たない。秘密は VM に置くしかなく、AI もインスタンスロールで読めたので、守りにならなかった（設計書 4-3）
    const gatewayInvoke = new cognito.ResourceServerScope({ scopeName: 'invoke', scopeDescription: '' });
    const whoamiRead = new cognito.ResourceServerScope({ scopeName: 'read', scopeDescription: '' });
    const client = new cognito.UserPoolClient(this, 'WebClient', {
      userPool: identity.userPool,
      userPoolClientName: `web-${user}`,
      generateSecret: false,
      authFlows: {},
      oAuth: {
        flows: { authorizationCodeGrant: true },
        scopes: [
          cognito.OAuthScope.OPENID,
          cognito.OAuthScope.resourceServer(identity.gatewayResource, gatewayInvoke),
          cognito.OAuthScope.resourceServer(identity.whoamiResource, whoamiRead),
        ],
        // VM のトークンプロキシと、起動の Lambda（VM がないときのサインイン）の 2 つ
        callbackUrls: [`${siteUrl}/_auth/callback`, `${siteUrl}/_launch/callback`],
        logoutUrls: [`${siteUrl}/`],
      },
      accessTokenValidity: Duration.minutes(cfg.accessTokenMinutes),
      idTokenValidity: Duration.minutes(cfg.accessTokenMinutes),
      refreshTokenValidity: Duration.days(1),
    });
    new cognito.CfnManagedLoginBranding(this, 'Branding', {
      userPoolId: identity.userPool.userPoolId, clientId: client.userPoolClientId, useCognitoProvidedValues: true,
    });

    // VM が起動時に読む設定（秘密は入れない）
    new ssm.StringParameter(this, 'Config', {
      parameterName: paramName,
      stringValue: this.toJsonString({
        user,
        region: this.region,
        site_url: siteUrl,
        client_id: client.userPoolClientId,
        cognito_domain: identity.domainUrl,
        user_pool_id: identity.userPool.userPoolId,
        scopes: `openid ${identity.gatewayScope} ${identity.whoamiScope}`,
        efs_id: network.fileSystem.fileSystemId,
        efs_ap_id: base.accessPoint.accessPointId,
        idle_timeout_seconds: cfg.idleTimeoutMinutes * 60,
      }),
    });

    // VM のロールに足す権限は、起動時に読む自分の設定、ソフトの置き場の読み取り、
    // メトリクスの書き込みだけ（Bedrock も AWS の操作も付けない。設計書 4-3）
    const p = new iam.Policy(this, 'VmReads', {
      statements: [
        new iam.PolicyStatement({
          actions: ['ssm:GetParameter'],
          resources: [
            `arn:aws:ssm:${this.region}:${this.account}:parameter${paramName}`,
            `arn:aws:ssm:${this.region}:${this.account}:parameter${ownerSubParam}`,
            `arn:aws:ssm:${this.region}:${this.account}:parameter${cfg.paramPrefix}/gateway/*`,
          ],
        }),
        new iam.PolicyStatement({
          actions: ['s3:GetObject', 's3:ListBucket'],
          resources: [network.artifactBucket.bucketArn, network.artifactBucket.arnForObjects('*')],
        }),
        // CloudWatch agent が Claude Code のメトリクスを送る（C48）。AI も IMDS から使えるので、ログとトレースの書き込みは付けない
        new iam.PolicyStatement({ actions: ['cloudwatch:PutMetricData'], resources: ['*'] }),
      ],
    });
    p.attachToRole(base.role);

    new CfnOutput(this, 'SiteUrl', { value: siteUrl });
    new CfnOutput(this, 'LaunchTemplateId', { value: template.launchTemplateId ?? '' });

    acknowledge(this, [
      { id: 'AwsSolutions-IAM4', reason: 'CDK が作る補助の Lambda（クライアントの秘密の取得）' },
      { id: 'AwsSolutions-L1', reason: 'CDK が作る補助の Lambda のランタイム' },
      { id: 'AwsSolutions-IAM5', reason: 'ソフトの置き場の中身と、Gateway の URL のパラメーターを読む。PutMetricData はリソースで絞れない' },
      { id: 'AwsSolutions-SMG4', reason: 'Cognito のクライアントの秘密は Cognito 側でしか変えられない' },
    ]);
  }
}
