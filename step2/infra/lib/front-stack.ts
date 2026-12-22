import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import * as cdk from 'aws-cdk-lib';
import { CfnOutput, Duration, Stack, StackProps } from 'aws-cdk-lib';
import * as autoscaling from 'aws-cdk-lib/aws-autoscaling';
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
import { VM_AMI_PARAM } from './image-stack.js';

export interface FrontStackProps extends StackProps {
  readonly cfg: PocConfig;
  readonly network: NetworkStack;
  readonly certificate: acm.ICertificate;
  readonly landingCertificate: acm.ICertificate;
}

/**
 * 全開発者に共通の入口（設計書 4-2）。一度だけ作り、VM の作り直しでは変えない。
 * - CloudFront 1 つ。代替ドメイン *.<domain> で、開発者ごとのサブドメインをすべて受ける。
 * - オリジンは中継の nginx の DNS 名（gekko18-relay.<hostedZone>）。中継は ASG（0 台か 1 台、スポット）で、自動の公開 IP を持ち、
 *   登録の Lambda が起動のたびにレコードを書き換える。CloudFront とは、書き出した ACM の証明書で HTTPS にする。
 *   中継は Host の先頭のラベル（利用者名）で VM に渡す。
 * - VM は Cloud Map の private DNS 名前空間に、VM の管理（登録の Lambda）が EC2 のイベントで登録する。
 */
export class FrontStack extends Stack {
  constructor(scope: Construct, id: string, props: FrontStackProps) {
    super(scope, id, props);
    const { cfg, network, certificate, landingCertificate } = props;
    const project = 'gekko18-poc';

    // ---------------- VM の発見: Cloud Map ----------------
    const namespace = new sd.PrivateDnsNamespace(this, 'VmNamespace', {
      name: cfg.vmNamespace,
      vpc: network.vpc,
      description: 'Developer VMs, registered by the VM manager (one service per user)',
    });

    // ---------------- 中継の nginx ----------------
    const zone = route53.HostedZone.fromLookup(this, 'Zone', { domainName: cfg.hostedZone });
    // 中継が自分で置く証明書（ACM の書き出せる公開証明書）。Host と中継の名前の両方に一致するワイルドカードにする
    const relayCert = new acm.Certificate(this, 'RelayCert', {
      domainName: `*.${cfg.domain}`,
      validation: acm.CertificateValidation.fromDns(zone),
      allowExport: true,
    });
    // 中継の名前は、ワイルドカード *.<domain> の外に置く。中に置くと、中継が 0 台でレコードがないとき、
    // 名前がワイルドカードに一致して CloudFront 自身を指し、要求が CloudFront に戻る（403 になった）。
    // CloudFront は Host を SNI にして中継の証明書と照らすので、この名前は証明書に入っていなくてよい
    const relayName = `${cfg.prefix}-relay.${cfg.hostedZone}`;
    const relayRole = new iam.Role(this, 'RelayRole', {
      assumedBy: new iam.ServicePrincipal('ec2.amazonaws.com'),
      description: 'Relay nginx. Reads its nginx.conf and exports its own certificate.',
    });
    relayRole.addToPolicy(new iam.PolicyStatement({
      actions: ['s3:GetObject'],
      resources: [network.artifactBucket.arnForObjects('vm/relay-nginx.conf')],
    }));
    relayRole.addToPolicy(new iam.PolicyStatement({
      actions: ['acm:ExportCertificate'],
      resources: [relayCert.certificateArn],
    }));
    // nginx の用意ができたら、ライフサイクルフックを完了させる。完了で、登録の Lambda が中継の名前を書き換える
    const relayAsgName = `${cfg.prefix}-relay`;
    relayRole.addToPolicy(new iam.PolicyStatement({
      actions: ['autoscaling:CompleteLifecycleAction'],
      resources: [`arn:aws:autoscaling:${this.region}:${this.account}:autoScalingGroup:*:autoScalingGroupName/${relayAsgName}`],
    }));
    // 管理者が SSM で入るための最小の権限（D14 で nginx を壊すため）。VM のロールと同じ
    relayRole.addToPolicy(new iam.PolicyStatement({
      actions: ['ssm:UpdateInstanceInformation', 'ssmmessages:CreateControlChannel', 'ssmmessages:CreateDataChannel',
        'ssmmessages:OpenControlChannel', 'ssmmessages:OpenDataChannel'],
      resources: ['*'],
    }));
    const domainRe = cfg.domain.replace(/\./g, '\\\\.');
    const commands = [
      'set -euxo pipefail',
      // 調べるときは EC2 のコンソール出力で見る
      'exec > >(tee /dev/console) 2>&1',
      // t4g.nano（512 MiB）では dnf が OOM で止まるので、swap を足す
      'if [ ! -f /swapfile ]; then dd if=/dev/zero of=/swapfile bs=1M count=1024 && chmod 600 /swapfile && mkswap /swapfile; fi',
      'swapon /swapfile || true',
      'for i in $(seq 1 30); do dnf install -y nginx && break; sleep 10; done',
      'for i in $(seq 1 30); do aws s3 cp --region __REGION__ s3://__BUCKET__/vm/relay-nginx.conf /etc/nginx/nginx.conf && break; sleep 10; done',
      `sed -i -e 's/__DOMAIN_RE__/${domainRe}/g' -e 's/__NAMESPACE__/${cfg.vmNamespace}/g' /etc/nginx/nginx.conf`,
      // 証明書を書き出す。秘密鍵は乱数のパスフレーズで暗号化されて届くので、復号して root だけが読めるファイルに置く
      'install -d -m 700 -o root -g root /etc/nginx/tls',
      'umask 077',
      'openssl rand -hex 24 | tr -d "\\n" > /etc/nginx/tls/pass',
      'for i in $(seq 1 30); do aws acm export-certificate --region __REGION__ --certificate-arn __CERT__ --passphrase fileb:///etc/nginx/tls/pass > /etc/nginx/tls/export.json && break; sleep 10; done',
      `python3 -c 'import json; d=json.load(open("/etc/nginx/tls/export.json")); open("/etc/nginx/tls/fullchain.pem","w").write(d["Certificate"].strip()+"\\n"+d["CertificateChain"].strip()+"\\n"); open("/etc/nginx/tls/enc.pem","w").write(d["PrivateKey"])'`,
      'openssl pkey -in /etc/nginx/tls/enc.pem -passin file:/etc/nginx/tls/pass -out /etc/nginx/tls/key.pem',
      'rm -f /etc/nginx/tls/export.json /etc/nginx/tls/enc.pem /etc/nginx/tls/pass',
      // 秘密鍵が root だけに読めることを、コンソール出力に残す（試しの P5）
      'if runuser -u nobody -- cat /etc/nginx/tls/key.pem > /dev/null 2>&1; then echo "gekko key readable by nobody"; else echo "gekko key not readable by nobody"; fi',
      'nginx -t',
      // nginx が落ちたら起動し直す。続けて失敗したら、中継が自分を終了して ASG に替えさせる（D14）
      'install -d /etc/systemd/system/nginx.service.d',
      `printf '[Unit]\\nStartLimitIntervalSec=300\\nStartLimitBurst=3\\nOnFailure=gekko-relay-fail.service\\n[Service]\\nRestart=on-failure\\nRestartSec=5\\n' > /etc/systemd/system/nginx.service.d/gekko.conf`,
      `printf '[Unit]\\nDescription=Terminate the relay so that the ASG replaces it\\n[Service]\\nType=oneshot\\nExecStart=/usr/sbin/shutdown -h now\\n' > /etc/systemd/system/gekko-relay-fail.service`,
      'systemctl daemon-reload',
      'systemctl enable --now nginx',
      'echo "gekko relay ready"',
      // ASG に、用意ができたことを知らせる。知らせずに 10 分たつと、ASG がこの中継を終了して替える
      'TOKEN=$(curl -sX PUT http://169.254.169.254/latest/api/token -H "X-aws-ec2-metadata-token-ttl-seconds: 60")',
      'IID=$(curl -s -H "X-aws-ec2-metadata-token: $TOKEN" http://169.254.169.254/latest/meta-data/instance-id)',
      `aws autoscaling complete-lifecycle-action --region __REGION__ --auto-scaling-group-name __ASG__ --lifecycle-hook-name relay-ready --lifecycle-action-result CONTINUE --instance-id "$IID"`,
    ];
    const conf = readFileSync(path.join(import.meta.dirname, '..', 'vm', 'relay-nginx.conf'), 'utf8');
    const rev = createHash('sha256').update(JSON.stringify(commands)).update(conf).digest('hex').slice(0, 8);
    const userData = ec2.UserData.forLinux();
    userData.addCommands(
      `# relay rev: ${rev}`,
      ...commands.map((c) => c.replace(/__REGION__/g, this.region).replace('__BUCKET__', network.artifactBucket.bucketName)
        .replace('__CERT__', relayCert.certificateArn).replace('__ASG__', relayAsgName)),
    );
    const template = new ec2.LaunchTemplate(this, 'RelayTemplate', {
      instanceType: new ec2.InstanceType('t4g.micro'),
      machineImage: ec2.MachineImage.latestAmazonLinux2023({ cpuType: ec2.AmazonLinuxCpuType.ARM_64 }),
      role: relayRole,
      securityGroup: network.relaySg,
      userData,
      // CloudFront がインターネット側から届くよう、自動の公開 IP を付ける。受信は SG で CloudFront の 443 だけ
      associatePublicIpAddress: true,
      requireImdsv2: true,
      httpPutResponseHopLimit: 1,
      // standard では、起動直後の dnf が CPU の基準の割合に抑えられ、3〜6 分かかった（段階 2 の山 1、D1）。
      // 中継は小さいので、unlimited の追加の課金はわずかである（推定）
      cpuCredits: ec2.CpuCredits.UNLIMITED,
      blockDevices: [{ deviceName: '/dev/xvda', volume: ec2.BlockDeviceVolume.ebs(8, { encrypted: true, volumeType: ec2.EbsDeviceVolumeType.GP3 }) }],
      // nginx が続けて落ちたときの shutdown を、終了にする
      instanceInitiatedShutdownBehavior: ec2.InstanceInitiatedShutdownBehavior.TERMINATE,
    });
    // 中継は 0 台か 1 台。VM がなければ 0 にする（段階 2 の計画 2 章）。スポットで、空きがなければ別の小さい Arm に替える
    const relayAsg = new autoscaling.AutoScalingGroup(this, 'RelayAsg', {
      autoScalingGroupName: relayAsgName,
      vpc: network.vpc,
      vpcSubnets: { subnetType: ec2.SubnetType.PUBLIC },
      minCapacity: 0,
      maxCapacity: 1,
      // 台数は起動の Lambda と登録の Lambda が変える。デプロイでは決めない（最初は 0 台）
      mixedInstancesPolicy: {
        launchTemplate: template,
        // t4g.nano は外す。dnf に 6 分以上かかり、スポットのリバランスの推奨も続けて受けた（段階 2 の山 1、D1）
        launchTemplateOverrides: ['t4g.micro', 't4g.small'].map((t) => ({ instanceType: new ec2.InstanceType(t) })),
        instancesDistribution: {
          onDemandBaseCapacity: 0,
          onDemandPercentageAboveBaseCapacity: Number(this.node.tryGetContext('gekko:relayOnDemandPercent') ?? '0'),
          spotAllocationStrategy: autoscaling.SpotAllocationStrategy.PRICE_CAPACITY_OPTIMIZED,
        },
      },
      capacityRebalance: true,
    });
    relayAsg.addLifecycleHook('RelayReady', {
      lifecycleHookName: 'relay-ready',
      lifecycleTransition: autoscaling.LifecycleTransition.INSTANCE_LAUNCHING,
      defaultResult: autoscaling.DefaultResult.ABANDON,
      heartbeatTimeout: Duration.minutes(10),
    });
    cdk.Tags.of(relayAsg).add('Name', `${cfg.prefix}-relay`);
    cdk.Tags.of(relayAsg).add('gekko18-role', 'relay');

    // ---------------- VM の管理: 起動の Lambda ----------------
    const launch = new lambda.Function(this, 'Launch', {
      runtime: lambda.Runtime.PYTHON_3_13,
      architecture: lambda.Architecture.ARM_64,
      handler: 'index.handler',
      code: lambda.Code.fromAsset(path.join(import.meta.dirname, '..', 'lambda', 'launch'), { exclude: ['tests', '__pycache__'] }),
      timeout: Duration.seconds(30),
      memorySize: 256,
      environment: {
        PROJECT_TAG: project, PARAM_PREFIX: cfg.paramPrefix, DOMAIN: cfg.domain, RELAY_ASG: relayAsgName,
        LANDING_HOST: cfg.domain,
      },
    });
    const ec2Arn = (resource: string, account: string = this.account) => `arn:aws:ec2:${this.region}:${account}:${resource}`;
    launch.addToRolePolicy(new iam.PolicyStatement({ actions: ['ec2:DescribeInstances'], resources: ['*'] }));
    launch.addToRolePolicy(new iam.PolicyStatement({
      actions: ['ssm:GetParameter'],
      resources: ['config', 'launch', 'owner-sub'].map((n) => `arn:aws:ssm:${this.region}:${this.account}:parameter${cfg.paramPrefix}/*/${n}`),
    }));
    // ランディングページの設定と、セッションに署名する鍵（鍵は Lambda が最初に作る。AWS 管理の aws/ssm キーで暗号化）
    launch.addToRolePolicy(new iam.PolicyStatement({
      actions: ['ssm:GetParameter', 'ssm:PutParameter'],
      resources: [`arn:aws:ssm:${this.region}:${this.account}:parameter${cfg.paramPrefix}/_landing/*`],
    }));
    // ランディングページの終了のボタン。PoC のタグを持つ VM だけ。どの VM かは、Lambda がセッションの利用者名で探す
    launch.addToRolePolicy(new iam.PolicyStatement({
      actions: ['ec2:TerminateInstances'], resources: [ec2Arn('instance/*')],
      conditions: { StringEquals: { 'aws:ResourceTag/project': project } },
    }));
    // 起動は、PoC の起動テンプレートからだけ。タグのない VM は作れない
    launch.addToRolePolicy(new iam.PolicyStatement({
      actions: ['ec2:RunInstances'], resources: [ec2Arn('instance/*')],
      conditions: { StringEquals: { 'aws:RequestTag/project': project }, StringLike: { 'aws:RequestTag/Owner': '*' } },
    }));
    launch.addToRolePolicy(new iam.PolicyStatement({
      actions: ['ec2:RunInstances'], resources: [ec2Arn('launch-template/*'), ec2Arn('security-group/*'), ec2Arn('subnet/*')],
      conditions: { StringEquals: { 'aws:ResourceTag/project': project } },
    }));
    launch.addToRolePolicy(new iam.PolicyStatement({
      actions: ['ec2:RunInstances'], resources: [ec2Arn('volume/*'), ec2Arn('network-interface/*'), ec2Arn('image/*', '')],
    }));
    // 起動テンプレートは AMI を resolve:ssm で読むので、起動する側にもそのパラメーターを読む権限が要る
    launch.addToRolePolicy(new iam.PolicyStatement({
      actions: ['ssm:GetParameters'],
      resources: [`arn:aws:ssm:${this.region}:${this.account}:parameter${VM_AMI_PARAM}`],
    }));
    launch.addToRolePolicy(new iam.PolicyStatement({
      actions: ['ec2:CreateTags'], resources: [ec2Arn('instance/*'), ec2Arn('volume/*'), ec2Arn('network-interface/*')],
      conditions: { StringEquals: { 'ec2:CreateAction': 'RunInstances' } },
    }));
    launch.addToRolePolicy(new iam.PolicyStatement({
      actions: ['iam:PassRole'],
      resources: Object.values(network.users).map((u) => u.role.roleArn),
      conditions: { StringEquals: { 'iam:PassedToService': 'ec2.amazonaws.com' } },
    }));
    launch.addToRolePolicy(new iam.PolicyStatement({ actions: ['autoscaling:DescribeAutoScalingGroups'], resources: ['*'] }));
    launch.addToRolePolicy(new iam.PolicyStatement({
      actions: ['autoscaling:SetDesiredCapacity'],
      resources: [`arn:aws:autoscaling:${this.region}:${this.account}:autoScalingGroup:*:autoScalingGroupName/${relayAsgName}`],
    }));
    const launchUrl = launch.addFunctionUrl({ authType: lambda.FunctionUrlAuthType.AWS_IAM });
    // 関数 URL には Host を渡せない（関数 URL の名前でなければ受けない）ので、Host を別のヘッダーに写す
    const copyHost = new cloudfront.Function(this, 'CopyHost', {
      runtime: cloudfront.FunctionRuntime.JS_2_0,
      comment: 'Copy the viewer Host to x-gekko-host for the launch Lambda',
      code: cloudfront.FunctionCode.fromInline(
        "function handler(event) { var r = event.request; r.headers['x-gekko-host'] = { value: r.headers.host.value }; return r; }"),
    });

    // ---------------- CloudFront 1 つ ----------------
    const distribution = new cloudfront.Distribution(this, 'Cdn', {
      comment: `${cfg.prefix} developers`,
      domainNames: [`*.${cfg.domain}`],
      certificate,
      defaultBehavior: {
        // 中継は ASG で替わるので、インスタンスを指す VPC オリジンではなく、登録の Lambda が書き換える DNS 名を指す
        origin: new origins.HttpOrigin(relayName, {
          protocolPolicy: cloudfront.OriginProtocolPolicy.HTTPS_ONLY,
          originSslProtocols: [cloudfront.OriginSslPolicy.TLS_V1_2],
          readTimeout: Duration.seconds(60),
          // 中継がない（0 台か入れ替え中）ときに、すぐ起動の画面に回す
          connectionTimeout: Duration.seconds(2),
          connectionAttempts: 1,
        }),
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        allowedMethods: cloudfront.AllowedMethods.ALLOW_ALL,
        cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
        // Host を中継に渡す。中継は Host で利用者の VM を選ぶ。CloudFront は Host を SNI にも使い、中継の証明書と照らす
        originRequestPolicy: cloudfront.OriginRequestPolicy.ALL_VIEWER,
      },
      additionalBehaviors: {
        '/_launch/*': {
          origin: origins.FunctionUrlOrigin.withOriginAccessControl(launchUrl),
          viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
          allowedMethods: cloudfront.AllowedMethods.ALLOW_GET_HEAD,
          cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
          originRequestPolicy: cloudfront.OriginRequestPolicy.ALL_VIEWER_EXCEPT_HOST_HEADER,
          functionAssociations: [{ function: copyHost, eventType: cloudfront.FunctionEventType.VIEWER_REQUEST }],
        },
      },
      // VM か中継がないと 502 か 504 になる。そのときは起動の画面を返す（段階 2 の計画 2-4）
      errorResponses: [502, 504].map((httpStatus) => ({
        httpStatus, responseHttpStatus: 503, responsePagePath: '/_launch/', ttl: Duration.seconds(0),
      })),
      priceClass: cloudfront.PriceClass.PRICE_CLASS_200,
    });
    const target = route53.RecordTarget.fromAlias(new route53Targets.CloudFrontTarget(distribution));
    new route53.ARecord(this, 'Wildcard4', { zone, recordName: `*.${cfg.domain}`, target });
    new route53.AaaaRecord(this, 'Wildcard6', { zone, recordName: `*.${cfg.domain}`, target });

    // ---------------- ランディングページ: 別の CloudFront（段階 2 の計画 2-2） ----------------
    // 開発者の配信とは、オリジンもエラーの扱いも違うので分ける。中身は起動の Lambda が Host で振り分けて返す
    const landing = new cloudfront.Distribution(this, 'LandingCdn', {
      comment: `${cfg.prefix} landing page`,
      domainNames: [cfg.domain],
      certificate: landingCertificate,
      defaultBehavior: {
        origin: origins.FunctionUrlOrigin.withOriginAccessControl(launchUrl),
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        allowedMethods: cloudfront.AllowedMethods.ALLOW_ALL,
        cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
        originRequestPolicy: cloudfront.OriginRequestPolicy.ALL_VIEWER_EXCEPT_HOST_HEADER,
        functionAssociations: [{ function: copyHost, eventType: cloudfront.FunctionEventType.VIEWER_REQUEST }],
      },
      priceClass: cloudfront.PriceClass.PRICE_CLASS_200,
    });
    const landingTarget = route53.RecordTarget.fromAlias(new route53Targets.CloudFrontTarget(landing));
    new route53.ARecord(this, 'Landing4', { zone, recordName: cfg.domain, target: landingTarget });
    new route53.AaaaRecord(this, 'Landing6', { zone, recordName: cfg.domain, target: landingTarget });

    // ---------------- VM の管理: Cloud Map への登録 ----------------
    const register = new lambda.Function(this, 'Register', {
      runtime: lambda.Runtime.PYTHON_3_13,
      architecture: lambda.Architecture.ARM_64,
      handler: 'index.handler',
      code: lambda.Code.fromAsset(path.join(import.meta.dirname, '..', 'lambda', 'register')),
      timeout: Duration.seconds(60),
      memorySize: 256,
      environment: {
        NAMESPACE_ID: namespace.namespaceId, PROJECT_TAG: project, ZONE_ID: zone.hostedZoneId, RELAY_NAME: relayName,
        RELAY_ASG: relayAsgName,
      },
    });
    register.addToRolePolicy(new iam.PolicyStatement({
      actions: ['autoscaling:SetDesiredCapacity'],
      resources: [`arn:aws:autoscaling:${this.region}:${this.account}:autoScalingGroup:*:autoScalingGroupName/${relayAsgName}`],
    }));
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
    new events.Rule(this, 'RelayReady', {
      description: 'Point the relay name to a gekko18 relay when it has completed its launch lifecycle hook',
      eventPattern: {
        source: ['aws.autoscaling'],
        detailType: ['EC2 Instance Launch Successful'],
        detail: { AutoScalingGroupName: [relayAsgName] },
      },
      targets: [new eventsTargets.LambdaFunction(register)],
    });

    new CfnOutput(this, 'SiteUrlPattern', { value: `https://<user>.${cfg.domain}` });
    new CfnOutput(this, 'LandingUrl', { value: `https://${cfg.domain}` });
    new CfnOutput(this, 'RelayAsgName', { value: relayAsg.autoScalingGroupName });
    new CfnOutput(this, 'RelayName', { value: relayName });
    new CfnOutput(this, 'VmNamespaceId', { value: namespace.namespaceId });

    acknowledge(this, [
      { id: 'AwsSolutions-IAM4', reason: 'Lambda の基本の実行ロール（ログの書き込み）' },
      { id: 'AwsSolutions-IAM5', reason: 'Cloud Map のサービスと VM は Lambda が作るので ARN を前もって決められない。Describe 系はリソースで絞れない。RunInstances と TerminateInstances はタグで絞る' },
      { id: 'AwsSolutions-L1', reason: 'PoC の Lambda のランタイム' },
      { id: 'AwsSolutions-EC28', reason: 'PoC の中継は詳細モニタリングを使わない' },
      { id: 'AwsSolutions-EC29', reason: 'PoC の中継は終了保護を付けない' },
      { id: 'AwsSolutions-CFR1', reason: 'PoC では地域の制限をかけない' },
      { id: 'AwsSolutions-CFR2', reason: 'PoC では WAF を置かない' },
      { id: 'AwsSolutions-CFR3', reason: 'PoC ではアクセスログを取らない' },
      { id: 'AwsSolutions-AS3', reason: 'PoC の中継の ASG は通知を使わない' },
      { id: 'AwsSolutions-EC26', reason: 'EBS の暗号化は起動テンプレートで指定している（規則が起動テンプレートの参照を読めない）' },
    ]);
  }
}
