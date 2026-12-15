import { CfnOutput, Duration, Stack, StackProps, Tags } from 'aws-cdk-lib';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as origins from 'aws-cdk-lib/aws-cloudfront-origins';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import { acknowledge } from './nag.js';
import { Construct } from 'constructs';
import { PocConfig } from './config.js';
import { IdentityStack } from './identity-stack.js';
import { NetworkStack } from './network-stack.js';

export interface DevEnvStackProps extends StackProps {
  readonly cfg: PocConfig;
  /** Cognito のユーザー名。VM の所有者。 */
  readonly user: string;
  readonly network: NetworkStack;
  readonly identity: IdentityStack;
}

/**
 * 開発者 1 人分の環境: VM、CloudFront（VPC origin）、Cognito の web クライアント、VM が読む設定。
 * VM は起動時に SSM の設定を読み、bootstrap.sh で中身を作る（vm/ を見よ）。
 */
export class DevEnvStack extends Stack {
  constructor(scope: Construct, id: string, props: DevEnvStackProps) {
    super(scope, id, props);
    const { cfg, user, network, identity } = props;
    const base = network.users[user];
    const paramName = `${cfg.paramPrefix}/${user}/config`;

    // 受信は CloudFront からだけ。同じグループどうしも許さない（VM どうしの通信を禁じる。C23）
    const sg = new ec2.SecurityGroup(this, 'VmSg', { vpc: network.vpc, allowAllOutbound: false, description: `VM of ${user}` });
    const cfPrefixList = ec2.PrefixList.fromLookup(this, 'CloudFrontOrigin', { prefixListName: 'com.amazonaws.global.cloudfront.origin-facing' });
    sg.addIngressRule(ec2.Peer.prefixList(cfPrefixList.prefixListId), ec2.Port.tcp(80), 'CloudFront VPC origin');
    sg.addEgressRule(ec2.Peer.ipv4(network.vpc.vpcCidrBlock), ec2.Port.tcp(443), 'VPC endpoints');
    sg.addEgressRule(ec2.Peer.ipv4(network.vpc.vpcCidrBlock), ec2.Port.tcp(2049), 'EFS');
    const s3PrefixList = ec2.PrefixList.fromLookup(this, 'S3', { prefixListName: `com.amazonaws.${this.region}.s3` });
    sg.addEgressRule(ec2.Peer.prefixList(s3PrefixList.prefixListId), ec2.Port.tcp(443), 'S3 gateway endpoint');

    const instance = new ec2.Instance(this, 'Vm', {
      vpc: network.vpc,
      vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
      instanceType: new ec2.InstanceType(cfg.instanceType),
      machineImage: ec2.MachineImage.latestAmazonLinux2023(),
      role: base.role,
      securityGroup: sg,
      blockDevices: [{ deviceName: '/dev/xvda', volume: ec2.BlockDeviceVolume.ebs(30, { encrypted: true, volumeType: ec2.EbsDeviceVolumeType.GP3 }) }],
      userDataCausesReplacement: true,
    });
    // IMDSv2 を必須にし、ホップ数 1 でコンテナから IMDS に届かないようにする（起動テンプレートを使うので CDK の requireImdsv2 は使わない）
    (instance.node.defaultChild as ec2.CfnInstance).addPropertyOverride('MetadataOptions', {
      HttpTokens: 'required', HttpPutResponseHopLimit: 1, HttpEndpoint: 'enabled',
    });
    const cfnVm = instance.node.defaultChild as ec2.CfnInstance;
    // 高負荷が続いたときの追加課金を避ける（unlimited にしない）
    cfnVm.creditSpecification = { cpuCredits: 'standard' };
    if (cfg.spot) {
      // 1 回限りのスポット。persistent にすると、インスタンスを終了したときに要求が開き直り、
      // CloudFormation の管理外のインスタンスが起動する（cdk destroy や置き換えのたび）。
      // 回収されたら終了する。作業領域は EFS に残り、このスタックを作り直せば戻る。
      const lt = new ec2.LaunchTemplate(this, 'Spot', {
        spotOptions: { requestType: ec2.SpotRequestType.ONE_TIME, interruptionBehavior: ec2.SpotInstanceInterruption.TERMINATE },
      });
      cfnVm.launchTemplate = { launchTemplateId: lt.launchTemplateId, version: lt.latestVersionNumber };
    }
    Tags.of(instance).add('Owner', user);
    Tags.of(instance).add('Name', `${cfg.prefix}-${user}`);
    instance.userData.addCommands(
      'set -euxo pipefail',
      'install -d -m 700 /opt/gekko',
      `aws s3 cp --recursive --region ${this.region} s3://${network.artifactBucket.bucketName}/vm/ /opt/gekko/vm/`,
      `GEKKO_USER=${user} GEKKO_REGION=${this.region} GEKKO_PARAM=${paramName} GEKKO_GATEWAY_PARAMS=${cfg.paramPrefix}/gateway ` +
        `GEKKO_BUCKET=${network.artifactBucket.bucketName} bash /opt/gekko/vm/bootstrap.sh > /var/log/gekko-bootstrap.log 2>&1`,
    );

    const distribution = new cloudfront.Distribution(this, 'Cdn', {
      comment: `${cfg.prefix} ${user}`,
      defaultBehavior: {
        origin: origins.VpcOrigin.withEc2Instance(instance, {
          httpPort: 80, protocolPolicy: cloudfront.OriginProtocolPolicy.HTTP_ONLY, readTimeout: Duration.seconds(60),
        }),
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        allowedMethods: cloudfront.AllowedMethods.ALLOW_ALL,
        cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
        originRequestPolicy: cloudfront.OriginRequestPolicy.ALL_VIEWER,
      },
      priceClass: cloudfront.PriceClass.PRICE_CLASS_200,
    });
    const siteUrl = `https://${distribution.distributionDomainName}`;

    // 開発者の web クライアント。認証プロキシが認可コードで使い、トークンの代理がリフレッシュに使う
    const gatewayInvoke = new cognito.ResourceServerScope({ scopeName: 'invoke', scopeDescription: '' });
    const whoamiRead = new cognito.ResourceServerScope({ scopeName: 'read', scopeDescription: '' });
    const client = new cognito.UserPoolClient(this, 'WebClient', {
      userPool: identity.userPool,
      userPoolClientName: `web-${user}`,
      generateSecret: true,
      authFlows: {},
      oAuth: {
        flows: { authorizationCodeGrant: true },
        scopes: [
          cognito.OAuthScope.OPENID,
          cognito.OAuthScope.resourceServer(identity.gatewayResource, gatewayInvoke),
          cognito.OAuthScope.resourceServer(identity.whoamiResource, whoamiRead),
        ],
        callbackUrls: [`${siteUrl}/_auth/callback`],
        logoutUrls: [`${siteUrl}/`],
      },
      accessTokenValidity: Duration.minutes(cfg.accessTokenMinutes),
      idTokenValidity: Duration.minutes(cfg.accessTokenMinutes),
      refreshTokenValidity: Duration.days(1),
    });
    new cognito.CfnManagedLoginBranding(this, 'Branding', {
      userPoolId: identity.userPool.userPoolId, clientId: client.userPoolClientId, useCognitoProvidedValues: true,
    });
    const clientSecret = new secretsmanager.Secret(this, 'WebClientSecret', {
      secretName: `${cfg.prefix}/${user}/web-client`,
      secretObjectValue: { client_secret: client.userPoolClientSecret },
    });

    // VM が起動時に読む設定（秘密は入れない）
    new ssm.StringParameter(this, 'Config', {
      parameterName: paramName,
      stringValue: this.toJsonString({
        user,
        region: this.region,
        site_url: siteUrl,
        client_id: client.userPoolClientId,
        client_secret_arn: clientSecret.secretArn,
        cognito_domain: identity.domainUrl,
        user_pool_id: identity.userPool.userPoolId,
        scopes: `openid ${identity.gatewayScope} ${identity.whoamiScope}`,
        efs_id: network.fileSystem.fileSystemId,
        efs_ap_id: base.accessPoint.accessPointId,
      }),
    });

    // VM のロールに足す権限は、自分の設定と秘密、ソフトの置き場の読み取りだけ（Bedrock は付けない）
    const p = new iam.Policy(this, 'VmReads', {
      statements: [
        new iam.PolicyStatement({
          actions: ['ssm:GetParameter'],
          resources: [
            `arn:aws:ssm:${this.region}:${this.account}:parameter${paramName}`,
            `arn:aws:ssm:${this.region}:${this.account}:parameter${cfg.paramPrefix}/gateway/*`,
          ],
        }),
        new iam.PolicyStatement({
          actions: ['secretsmanager:GetSecretValue'],
          resources: [`arn:aws:secretsmanager:${this.region}:${this.account}:secret:${cfg.prefix}/${user}/web-client-*`],
        }),
        new iam.PolicyStatement({
          actions: ['s3:GetObject', 's3:ListBucket'],
          resources: [network.artifactBucket.bucketArn, network.artifactBucket.arnForObjects('*')],
        }),
      ],
    });
    p.attachToRole(base.role);

    new CfnOutput(this, 'SiteUrl', { value: siteUrl });
    new CfnOutput(this, 'InstanceId', { value: instance.instanceId });

    acknowledge(this, [
      { id: 'AwsSolutions-IAM4', reason: 'CDK が作る補助の Lambda（クライアントの秘密の取得）' },
      { id: 'AwsSolutions-L1', reason: 'CDK が作る補助の Lambda のランタイム' },
      { id: 'AwsSolutions-EC28', reason: 'PoC の VM は詳細モニタリングを使わない' },
      { id: 'AwsSolutions-EC29', reason: 'PoC の VM は終了保護を付けない（使い終わったら消す）' },
      { id: 'AwsSolutions-CFR1', reason: 'PoC では地域の制限をかけない' },
      { id: 'AwsSolutions-CFR2', reason: 'PoC では WAF を置かない' },
      { id: 'AwsSolutions-CFR3', reason: 'PoC ではアクセスログを取らない' },
      { id: 'AwsSolutions-CFR4', reason: '既定の CloudFront の証明書を使う（PoC）' },
      { id: 'AwsSolutions-CFR5', reason: 'CloudFront と VM の間は VPC origin の中の HTTP（PoC）' },
      { id: 'AwsSolutions-IAM5', reason: 'ソフトの置き場の中身と、Gateway の URL のパラメーターを読む' },
      { id: 'AwsSolutions-SMG4', reason: 'Cognito のクライアントの秘密は Cognito 側でしか変えられない' },
    ]);
  }
}
