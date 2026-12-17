import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import { CfnOutput, Duration, Stack, StackProps } from 'aws-cdk-lib';
import * as acm from 'aws-cdk-lib/aws-certificatemanager';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as origins from 'aws-cdk-lib/aws-cloudfront-origins';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as events from 'aws-cdk-lib/aws-events';
import * as eventsTargets from 'aws-cdk-lib/aws-events-targets';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as route53 from 'aws-cdk-lib/aws-route53';
import * as route53Targets from 'aws-cdk-lib/aws-route53-targets';
import * as sd from 'aws-cdk-lib/aws-servicediscovery';
import { acknowledge } from './nag.js';
import { Construct } from 'constructs';
import { PocConfig } from './config.js';
import { NetworkStack } from './network-stack.js';

export interface FrontStackProps extends StackProps {
  readonly cfg: PocConfig;
  readonly network: NetworkStack;
  readonly certificate: acm.ICertificate;
}

/**
 * 全開発者に共通の入口（設計書 4-2）。一度だけ作り、VM の作り直しでは変えない。
 * - CloudFront 1 つ。代替ドメイン *.<domain> で、開発者ごとのサブドメインをすべて受ける。
 * - VPC オリジンは中継の nginx（EC2 1 台、公開 IP なし）だけを指す。中継は Host の先頭のラベル（利用者名）で VM に渡す。
 * - VM は Cloud Map の private DNS 名前空間に、VM の管理（登録の Lambda）が EC2 のイベントで登録する。
 */
export class FrontStack extends Stack {
  constructor(scope: Construct, id: string, props: FrontStackProps) {
    super(scope, id, props);
    const { cfg, network, certificate } = props;
    const project = 'gekko18-poc';

    // ---------------- VM の発見: Cloud Map ----------------
    const namespace = new sd.PrivateDnsNamespace(this, 'VmNamespace', {
      name: cfg.vmNamespace,
      vpc: network.vpc,
      description: 'Developer VMs, registered by the VM manager (one service per user)',
    });

    // ---------------- 中継の nginx ----------------
    const relayRole = new iam.Role(this, 'RelayRole', {
      assumedBy: new iam.ServicePrincipal('ec2.amazonaws.com'),
      description: 'Relay nginx. Reads only its nginx.conf from the artifact bucket.',
    });
    relayRole.addToPolicy(new iam.PolicyStatement({
      actions: ['s3:GetObject'],
      resources: [network.artifactBucket.arnForObjects('vm/relay-nginx.conf')],
    }));
    const domainRe = cfg.domain.replace(/\./g, '\\\\.');
    const relay = new ec2.Instance(this, 'Relay', {
      vpc: network.vpc,
      vpcSubnets: { subnetType: ec2.SubnetType.PUBLIC },
      // 公開 IP は持たない。AL2023 のリポジトリと設定は、S3 のゲートウェイ型エンドポイントから取る
      associatePublicIpAddress: false,
      instanceType: new ec2.InstanceType('t4g.nano'),
      machineImage: ec2.MachineImage.latestAmazonLinux2023({ cpuType: ec2.AmazonLinuxCpuType.ARM_64 }),
      role: relayRole,
      securityGroup: network.relaySg,
      blockDevices: [{ deviceName: '/dev/xvda', volume: ec2.BlockDeviceVolume.ebs(8, { encrypted: true, volumeType: ec2.EbsDeviceVolumeType.GP3 }) }],
      userDataCausesReplacement: true,
    });
    (relay.node.defaultChild as ec2.CfnInstance).addPropertyOverride('MetadataOptions', {
      HttpTokens: 'required', HttpPutResponseHopLimit: 1, HttpEndpoint: 'enabled',
    });
    (relay.node.defaultChild as ec2.CfnInstance).creditSpecification = { cpuCredits: 'standard' };
    // 中継の版。user data と nginx.conf から決める。版が変わると中継の EC2 を作り直し、VPC オリジンも別の ID で作る。
    // CloudFront は、ディストリビューションにつながった VPC オリジンを更新できない（409）ため、
    // 新しいオリジンを作ってディストリビューションを付け替え、古いオリジンを消す順にする
    const commands = [
      'set -euxo pipefail',
      // 調べるときは EC2 のコンソール出力で見る（SSM で入る経路はない）
      'exec > >(tee /dev/console) 2>&1',
      // t4g.nano（512 MiB）では dnf が OOM で止まるので、swap を足す
      'if [ ! -f /swapfile ]; then dd if=/dev/zero of=/swapfile bs=1M count=1024 && chmod 600 /swapfile && mkswap /swapfile; fi',
      'swapon /swapfile || true',
      'for i in $(seq 1 30); do dnf install -y nginx && break; sleep 10; done',
      'for i in $(seq 1 30); do aws s3 cp --region __REGION__ s3://__BUCKET__/vm/relay-nginx.conf /etc/nginx/nginx.conf && break; sleep 10; done',
      `sed -i -e 's/__DOMAIN_RE__/${domainRe}/g' -e 's/__NAMESPACE__/${cfg.vmNamespace}/g' /etc/nginx/nginx.conf`,
      'nginx -t',
      'systemctl enable --now nginx',
      'echo "gekko relay ready"',
    ];
    const conf = readFileSync(path.join(import.meta.dirname, '..', 'vm', 'relay-nginx.conf'), 'utf8');
    const rev = createHash('sha256').update(JSON.stringify(commands)).update(conf).digest('hex').slice(0, 8);
    relay.userData.addCommands(
      `# relay rev: ${rev}`,
      ...commands.map((c) => c.replace('__REGION__', this.region).replace('__BUCKET__', network.artifactBucket.bucketName)),
    );
    Tags(relay, `${cfg.prefix}-relay`);

    // ---------------- CloudFront 1 つ ----------------
    const zone = route53.HostedZone.fromLookup(this, 'Zone', { domainName: cfg.hostedZone });
    const relayOrigin = new cloudfront.VpcOrigin(this, `RelayOrigin-${rev}`, {
      endpoint: cloudfront.VpcOriginEndpoint.ec2Instance(relay),
      vpcOriginName: `${cfg.prefix}-relay-${rev}`,
      httpPort: 80,
      protocolPolicy: cloudfront.OriginProtocolPolicy.HTTP_ONLY,
    });
    const distribution = new cloudfront.Distribution(this, 'Cdn', {
      comment: `${cfg.prefix} developers`,
      domainNames: [`*.${cfg.domain}`],
      certificate,
      defaultBehavior: {
        origin: origins.VpcOrigin.withVpcOrigin(relayOrigin, { readTimeout: Duration.seconds(60) }),
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        allowedMethods: cloudfront.AllowedMethods.ALLOW_ALL,
        cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
        // Host を中継に渡す。中継は Host で利用者の VM を選ぶ
        originRequestPolicy: cloudfront.OriginRequestPolicy.ALL_VIEWER,
      },
      priceClass: cloudfront.PriceClass.PRICE_CLASS_200,
    });
    const target = route53.RecordTarget.fromAlias(new route53Targets.CloudFrontTarget(distribution));
    new route53.ARecord(this, 'Wildcard4', { zone, recordName: `*.${cfg.domain}`, target });
    new route53.AaaaRecord(this, 'Wildcard6', { zone, recordName: `*.${cfg.domain}`, target });

    // ---------------- VM の管理: Cloud Map への登録 ----------------
    const register = new lambda.Function(this, 'Register', {
      runtime: lambda.Runtime.PYTHON_3_13,
      architecture: lambda.Architecture.ARM_64,
      handler: 'index.handler',
      code: lambda.Code.fromAsset(path.join(import.meta.dirname, '..', 'lambda', 'register')),
      timeout: Duration.seconds(60),
      memorySize: 256,
      environment: { NAMESPACE_ID: namespace.namespaceId, PROJECT_TAG: project },
    });
    register.addToRolePolicy(new iam.PolicyStatement({ actions: ['ec2:DescribeInstances'], resources: ['*'] }));
    register.addToRolePolicy(new iam.PolicyStatement({
      actions: ['servicediscovery:ListServices', 'servicediscovery:CreateService', 'servicediscovery:TagResource',
        'servicediscovery:ListInstances', 'servicediscovery:RegisterInstance', 'servicediscovery:DeregisterInstance',
        'servicediscovery:GetOperation'],
      resources: ['*'],
    }));
    // Cloud Map が、名前空間のホストゾーンにレコードを書く権限（呼び出し元の権限で行う）
    register.addToRolePolicy(new iam.PolicyStatement({
      actions: ['route53:ChangeResourceRecordSets', 'route53:GetHostedZone', 'route53:CreateHealthCheck',
        'route53:GetHealthCheck', 'route53:UpdateHealthCheck', 'route53:DeleteHealthCheck'],
      resources: ['*'],
    }));
    new events.Rule(this, 'VmStateChange', {
      description: 'Register a gekko18 VM in Cloud Map when it runs, and deregister it when it terminates',
      eventPattern: {
        source: ['aws.ec2'],
        detailType: ['EC2 Instance State-change Notification'],
        detail: { state: ['running', 'terminated'] },
      },
      targets: [new eventsTargets.LambdaFunction(register)],
    });

    new CfnOutput(this, 'SiteUrlPattern', { value: `https://<user>.${cfg.domain}` });
    new CfnOutput(this, 'RelayInstanceId', { value: relay.instanceId });
    new CfnOutput(this, 'VmNamespaceId', { value: namespace.namespaceId });

    acknowledge(this, [
      { id: 'AwsSolutions-IAM4', reason: 'Lambda の基本の実行ロール（ログの書き込み）' },
      { id: 'AwsSolutions-IAM5', reason: 'Cloud Map のサービスは利用者ごとに Lambda が作るので ARN を前もって決められない。DescribeInstances はリソースで絞れない' },
      { id: 'AwsSolutions-L1', reason: 'PoC の Lambda のランタイム' },
      { id: 'AwsSolutions-EC28', reason: 'PoC の中継は詳細モニタリングを使わない' },
      { id: 'AwsSolutions-EC29', reason: 'PoC の中継は終了保護を付けない' },
      { id: 'AwsSolutions-CFR1', reason: 'PoC では地域の制限をかけない' },
      { id: 'AwsSolutions-CFR2', reason: 'PoC では WAF を置かない' },
      { id: 'AwsSolutions-CFR3', reason: 'PoC ではアクセスログを取らない' },
      { id: 'AwsSolutions-CFR5', reason: 'CloudFront と中継の間は VPC オリジンの中の HTTP（PoC）' },
    ]);
  }
}

function Tags(instance: ec2.Instance, name: string): void {
  instance.instance.tags.setTag('Name', name);
}
