import * as path from 'node:path';
import * as cdk from 'aws-cdk-lib';
import { CfnOutput, Duration, RemovalPolicy, Stack, StackProps } from 'aws-cdk-lib';
import * as acm from 'aws-cdk-lib/aws-certificatemanager';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as origins from 'aws-cdk-lib/aws-cloudfront-origins';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as route53 from 'aws-cdk-lib/aws-route53';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import * as route53Targets from 'aws-cdk-lib/aws-route53-targets';
import { acknowledge } from './nag.js';
import { Construct } from 'constructs';
import { PocConfig } from './config.js';
import { NetworkStack } from './network-stack.js';
import { VM_AMI_PARAM } from './image-stack.js';
import { proxyRecordWrite } from './proxy-record.js';

export interface FrontStackProps extends StackProps {
  readonly cfg: PocConfig;
  readonly network: NetworkStack;
  readonly certificate: acm.ICertificate;
  readonly landingCertificate: acm.ICertificate;
}

/**
 * 全開発者に共通の入口（段階 3 の設計書）。
 * - Web function: チームの Web サイト、サインイン、VM と proxy の EC2 の起動、VM の終了。起動の権限はここだけが持つ。
 * - proxy の EC2 1 台: VM の入口の reverse proxy（nginx）、VM の出口の forward proxy（Squid。git には認証情報を付ける）。VM がある間だけ動く。Web function が起動し、終了時の Lambda（Identity スタック）が止める。
 * - CloudFront 2 つ: <domain> を Web function に、*.<domain> を proxy の EC2 に渡す。
 */
export class FrontStack extends Stack {
  constructor(scope: Construct, id: string, props: FrontStackProps) {
    super(scope, id, props);
    const { cfg, network, certificate, landingCertificate } = props;
    const project = 'gekko18-poc';
    const zone = route53.HostedZone.fromLookup(this, 'Zone', { domainName: cfg.hostedZone });

    // ---------------- proxy の EC2 ----------------
    // proxy が自分で置く証明書（ACM の書き出せる公開証明書）。CloudFront は Host を SNI にしてこの証明書と照らすので、
    // proxy の名前（cfg.proxyName）は証明書に入っていなくてよい。論理 ID は段階 2 のまま（変えると作り直しになる）
    const proxyCert = new acm.Certificate(this, 'RelayCert', {
      domainName: `*.${cfg.domain}`,
      validation: acm.CertificateValidation.fromDns(zone),
      allowExport: true,
    });
    const proxyRole = new iam.Role(this, 'ProxyRole', {
      assumedBy: new iam.ServicePrincipal('ec2.amazonaws.com'),
      description: 'Proxy EC2. Reads its settings and exports its own certificate. It cannot launch VMs.',
    });
    proxyRole.addToPolicy(new iam.PolicyStatement({
      actions: ['s3:GetObject'], resources: [network.artifactBucket.arnForObjects('proxy/*')],
    }));
    proxyRole.addToPolicy(new iam.PolicyStatement({
      actions: ['s3:ListBucket'], resources: [network.artifactBucket.bucketArn], conditions: { StringLike: { 's3:prefix': 'proxy/*' } },
    }));
    // Squid が許す、自分の Gateway のホスト名を知るため
    proxyRole.addToPolicy(new iam.PolicyStatement({
      actions: ['ssm:GetParameter'], resources: [`arn:aws:ssm:${this.region}:${this.account}:parameter${cfg.paramPrefix}/gateway/*`],
    }));
    // Squid が git に付けるトークンの元になる、GitHub App の Client ID と秘密鍵。scripts/github-app.sh が置く。読むのは root だけ（nginx と Squid は IMDS に届かない）
    proxyRole.addToPolicy(new iam.PolicyStatement({
      actions: ['ssm:GetParameter'], resources: [`arn:aws:ssm:${this.region}:${this.account}:parameter${cfg.paramPrefix}/github-app/*`],
    }));
    // Squid が TLS を解くための CA の証明書を、VM が読む場所に置く。秘密鍵は proxy から出さない
    proxyRole.addToPolicy(new iam.PolicyStatement({
      actions: ['ssm:PutParameter'], resources: [`arn:aws:ssm:${this.region}:${this.account}:parameter${cfg.paramPrefix}/egress-ca`],
    }));
    // Squid の記録。どの VM が、どのホストに出たか、断られたか（E14）
    const egressLog = new logs.LogGroup(this, 'EgressLogs', {
      logGroupName: `${cfg.prefix}-egress`, retention: logs.RetentionDays.ONE_WEEK, removalPolicy: RemovalPolicy.DESTROY,
    });
    egressLog.grant(proxyRole, 'logs:CreateLogStream', 'logs:PutLogEvents', 'logs:DescribeLogStreams');
    proxyRole.addToPolicy(new iam.PolicyStatement({ actions: ['acm:ExportCertificate'], resources: [proxyCert.certificateArn] }));
    // 管理者が SSM で入るための最小の権限。VM のロールと同じ
    proxyRole.addToPolicy(new iam.PolicyStatement({
      actions: ['ssm:UpdateInstanceInformation', 'ssmmessages:CreateControlChannel', 'ssmmessages:CreateDataChannel',
        'ssmmessages:OpenControlChannel', 'ssmmessages:OpenDataChannel'],
      resources: ['*'],
    }));
    const userData = ec2.UserData.forLinux();
    // user data は作ったときの 1 回だけ動く。変えても、今ある EC2 では動き直さないので、後から足したソフトは proxy/start.sh が入れる。
    // nginx を入れ、起動のたびに動く unit を置いて、自分で止まる。
    // 設定と証明書は、起動のたびに unit が取り直す（proxy/start.sh）
    userData.addCommands(
      'set -euxo pipefail',
      'exec > >(tee /dev/console) 2>&1',
      'for i in $(seq 1 30); do dnf install -y nginx && break; sleep 10; done',
      'rpm -q nginx',
      'install -d -m 755 /etc/gekko /etc/systemd/system/nginx.service.d',
      `printf 'REGION=%s\\nBUCKET=%s\\nCERT_ARN=%s\\n' '${this.region}' '${network.artifactBucket.bucketName}' '${proxyCert.certificateArn}' > /etc/gekko/proxy.env`,
      `cat > /etc/systemd/system/gekko-proxy.service <<'UNIT'
[Unit]
Description=Fetch the settings and the certificate, then start nginx
Wants=network-online.target
After=network-online.target
[Service]
Type=oneshot
RemainAfterExit=yes
EnvironmentFile=/etc/gekko/proxy.env
ExecStart=/bin/bash -c 'aws s3 cp --region "$REGION" "s3://$BUCKET/proxy/start.sh" /run/gekko-proxy-start.sh && exec bash /run/gekko-proxy-start.sh'
StandardOutput=journal+console
StandardError=journal+console
Restart=on-failure
RestartSec=3
[Install]
WantedBy=multi-user.target
UNIT`,
      `printf '[Service]\\nRestart=on-failure\\nRestartSec=5\\n' > /etc/systemd/system/nginx.service.d/gekko.conf`,
      'systemctl daemon-reload',
      'systemctl enable gekko-proxy',
      'echo "gekko proxy installed"',
      'shutdown -h now',
    );
    const proxy = new ec2.Instance(this, 'Proxy', {
      instanceName: `${cfg.prefix}-proxy`,
      vpc: network.vpc,
      vpcSubnets: { subnetGroupName: 'dev' },
      instanceType: new ec2.InstanceType('t4g.micro'),
      // デプロイのたびに新しい AMI に替わって作り直しにならないよう、ID を cdk.context.json に留める
      machineImage: ec2.MachineImage.latestAmazonLinux2023({ cpuType: ec2.AmazonLinuxCpuType.ARM_64, cachedInContext: true }),
      role: proxyRole,
      securityGroup: network.proxySg,
      userData,
      // CloudFront が届くよう、自動の公開 IP を付ける。停止して起動するたびに変わる。受信は SG で CloudFront の 443 だけ
      associatePublicIpAddress: true,
      httpTokens: ec2.HttpTokens.REQUIRED,
      httpPutResponseHopLimit: 1,
      blockDevices: [{ deviceName: '/dev/xvda', volume: ec2.BlockDeviceVolume.ebs(8, { encrypted: true, volumeType: ec2.EbsDeviceVolumeType.GP3 }) }],
      instanceInitiatedShutdownBehavior: ec2.InstanceInitiatedShutdownBehavior.STOP,
    });
    cdk.Tags.of(proxy).add('gekko18-role', 'proxy');
    // 停止して起動しても変わらない private IP。Users スタックが、VM から見た Squid の名前に使う。
    // スタックの export にすると、proxy を作り直すときに更新が止まるので、パラメーターで渡す
    new ssm.StringParameter(this, 'ProxyPrivateIp', { parameterName: `${cfg.paramPrefix}/proxy-private-ip`, stringValue: proxy.instancePrivateIp });
    // 止まっている間は文書用の IP を指す。値は Web function と終了時の Lambda が書き換える（CloudFormation は、ここが変わるまで直さない）
    new route53.ARecord(this, 'ProxyRecord', {
      zone, recordName: cfg.proxyName, ttl: Duration.seconds(60), target: route53.RecordTarget.fromIpAddresses('192.0.2.1'),
    });

    // ---------------- Web function ----------------
    const webName = `${cfg.prefix}-web`;
    const web = new lambda.WebFunction(this, 'Web', {
      webFunctionName: webName,
      code: lambda.WebFunctionCode.fromAssetToManagedBucket(path.join(import.meta.dirname, '..', '..', 'web', 'dist')),
      runtime: lambda.WebFunctionRuntime.NODEJS_24_X,
      environment: {
        PROJECT_TAG: project, PARAM_PREFIX: cfg.paramPrefix, DOMAIN: cfg.domain,
        PROXY_ID: proxy.instanceId, PROXY_NAME: cfg.proxyName, ZONE_ID: zone.hostedZoneId,
      },
      logGroup: new logs.LogGroup(this, 'WebLogs', { retention: logs.RetentionDays.ONE_WEEK, removalPolicy: RemovalPolicy.DESTROY }),
      timeout: Duration.seconds(30),
      defaultEndpointAuth: lambda.WebFunctionAuthType.IAM_AUTH,
      defaultEndpoint: { maxEnvironments: 5, rateLimit: 100 },
    });
    // 部品は関数名の欄に ARN を入れるが、公開と巻き戻しの失敗につながるので、名前に直す（entry-poc と同じ）
    const endpoint = web.endpoint.node.defaultChild as lambda.CfnWebFunctionEndpoint;
    for (const r of [web.resourceRevision, endpoint]) {
      r.addPropertyOverride('FunctionName', webName);
      r.addResourceDependency(web.resource);
    }
    const ec2Arn = (resource: string, account: string = this.account) => `arn:aws:ec2:${this.region}:${account}:${resource}`;
    const param = (name: string) => `arn:aws:ssm:${this.region}:${this.account}:parameter${name}`;
    const allow = (actions: string[], resources: string[], conditions?: Record<string, Record<string, unknown>>) =>
      web.addToRolePolicy(new iam.PolicyStatement({ actions, resources, conditions }));
    allow(['ec2:DescribeInstances'], ['*']);
    allow(['ssm:GetParameter'], ['/common', '/users/*/config', '/users/*/owner-sub'].map((n) => param(`${cfg.paramPrefix}${n}`)));
    // Web サイトの設定と、セッションの Cookie を封じる鍵（なければ Web function が作る。AWS 管理の aws/ssm キーで暗号化）
    allow(['ssm:GetParameter'], [param(`${cfg.paramPrefix}/_landing/*`)]);
    allow(['ssm:PutParameter'], [param(`${cfg.paramPrefix}/_landing/session-key`)]);
    // 終了は、開発者の VM だけ。どの VM かは、Web function がセッションの利用者名で探す
    allow(['ec2:TerminateInstances'], [ec2Arn('instance/*')],
      { StringEquals: { 'aws:ResourceTag/project': project }, StringLike: { 'aws:ResourceTag/Owner': '*' } });
    allow(['ec2:StartInstances'], [ec2Arn(`instance/${proxy.instanceId}`)]);
    // 起動は、PoC の起動テンプレートからだけ。タグのない VM は作れない
    allow(['ec2:RunInstances'], [ec2Arn('instance/*')],
      { StringEquals: { 'aws:RequestTag/project': project }, StringLike: { 'aws:RequestTag/Owner': '*' } });
    allow(['ec2:RunInstances'], [ec2Arn('launch-template/*'), ec2Arn('security-group/*'), ec2Arn('subnet/*')],
      { StringEquals: { 'aws:ResourceTag/project': project } });
    allow(['ec2:RunInstances'], [ec2Arn('volume/*'), ec2Arn('network-interface/*'), ec2Arn('image/*', '')]);
    // 起動テンプレートは AMI を resolve:ssm で読むので、起動する側にもそのパラメーターを読む権限が要る
    allow(['ssm:GetParameters'], [param(VM_AMI_PARAM)]);
    allow(['ec2:CreateTags'], [ec2Arn('instance/*'), ec2Arn('volume/*'), ec2Arn('network-interface/*')],
      { StringEquals: { 'ec2:CreateAction': 'RunInstances' } });
    // 登録用の Lambda が作った VM のロールだけ
    allow(['iam:PassRole'], [`arn:aws:iam::${this.account}:role/${cfg.prefix}/vm/*`],
      { StringEquals: { 'iam:PassedToService': 'ec2.amazonaws.com' } });
    allow(['route53:ListResourceRecordSets'], [zone.hostedZoneArn]);
    web.addToRolePolicy(proxyRecordWrite(zone, cfg.proxyName));

    // ---------------- CloudFront: Web サイト（<domain>） ----------------
    const webOrigin = new origins.HttpOrigin(web.endpoint.domainName, {
      originAccessControlId: new cloudfront.FunctionUrlOriginAccessControl(this, 'WebOac', {
        signing: cloudfront.Signing.SIGV4_ALWAYS_AMZ_AUTH,
      }).originAccessControlId,
    });
    const webBehavior = {
      origin: webOrigin,
      viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
      cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
      originRequestPolicy: cloudfront.OriginRequestPolicy.ALL_VIEWER_EXCEPT_HOST_HEADER,
    };
    const site = new cloudfront.Distribution(this, 'LandingCdn', {
      comment: `${cfg.prefix} team site`,
      domainNames: [cfg.domain],
      certificate: landingCertificate,
      defaultBehavior: { ...webBehavior, allowedMethods: cloudfront.AllowedMethods.ALLOW_ALL },
      priceClass: cloudfront.PriceClass.PRICE_CLASS_200,
    });
    const siteTarget = route53.RecordTarget.fromAlias(new route53Targets.CloudFrontTarget(site));
    new route53.ARecord(this, 'Landing4', { zone, recordName: cfg.domain, target: siteTarget });
    new route53.AaaaRecord(this, 'Landing6', { zone, recordName: cfg.domain, target: siteTarget });

    // ---------------- CloudFront: 開発者の VM（*.<domain>） ----------------
    const vms = new cloudfront.Distribution(this, 'Cdn', {
      comment: `${cfg.prefix} developers`,
      domainNames: [`*.${cfg.domain}`],
      certificate,
      defaultBehavior: {
        origin: new origins.HttpOrigin(cfg.proxyName, {
          protocolPolicy: cloudfront.OriginProtocolPolicy.HTTPS_ONLY,
          originSslProtocols: [cloudfront.OriginSslPolicy.TLS_V1_2],
          readTimeout: Duration.seconds(60),
          // proxy が止まっているときに、すぐ Web サイトへ移す画面に回す
          connectionTimeout: Duration.seconds(2),
          connectionAttempts: 1,
        }),
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        allowedMethods: cloudfront.AllowedMethods.ALLOW_ALL,
        cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
        // Host を proxy に渡す。proxy は Host で利用者の VM を選ぶ。CloudFront は Host を SNI にも使い、proxy の証明書と照らす
        originRequestPolicy: cloudfront.OriginRequestPolicy.ALL_VIEWER,
      },
      // Web サイトへ移すだけの静的な画面
      additionalBehaviors: { '/_launch/*': { ...webBehavior, allowedMethods: cloudfront.AllowedMethods.ALLOW_GET_HEAD } },
      // VM か proxy がないと 502 か 504 になる。そのときは、上の画面を返す
      errorResponses: [502, 504].map((httpStatus) => ({
        httpStatus, responseHttpStatus: 503, responsePagePath: '/_launch/', ttl: Duration.seconds(0),
      })),
      priceClass: cloudfront.PriceClass.PRICE_CLASS_200,
    });
    const vmTarget = route53.RecordTarget.fromAlias(new route53Targets.CloudFrontTarget(vms));
    new route53.ARecord(this, 'Wildcard4', { zone, recordName: `*.${cfg.domain}`, target: vmTarget });
    new route53.AaaaRecord(this, 'Wildcard6', { zone, recordName: `*.${cfg.domain}`, target: vmTarget });

    // Web function は、この 2 つの CloudFront からだけ呼べる
    web.endpoint.addToResourcePolicy(new iam.PolicyStatement({
      principals: [new iam.ServicePrincipal('cloudfront.amazonaws.com')],
      actions: ['lambda:InvokeWebFunctionEndpoint'],
      resources: [web.endpoint.endpointArn],
      conditions: { StringEquals: { 'aws:SourceArn': [site, vms].map((d) => `arn:aws:cloudfront::${this.account}:distribution/${d.distributionId}`) } },
    }));

    new CfnOutput(this, 'SiteUrl', { value: `https://${cfg.domain}` });
    new CfnOutput(this, 'VmUrlPattern', { value: `https://<user>.${cfg.domain}` });
    new CfnOutput(this, 'ProxyId', { value: proxy.instanceId });
    new CfnOutput(this, 'ProxyName', { value: cfg.proxyName });
    new CfnOutput(this, 'ZoneId', { value: zone.hostedZoneId });

    acknowledge(this, [
      { id: 'AwsSolutions-IAM4', reason: 'Lambda の基本の実行ロール（ログの書き込み）' },
      { id: 'AwsSolutions-IAM5', reason: 'Describe 系と SSM のセッションはリソースで絞れない。RunInstances と TerminateInstances はタグで絞る' },
      { id: 'AwsSolutions-L1', reason: 'CDK が作る補助の Lambda のランタイム' },
      { id: 'AwsSolutions-S1', reason: 'Web function のコードの置き場はアクセスログを取らない（PoC）' },
      { id: 'AwsSolutions-EC28', reason: 'PoC の proxy は詳細モニタリングを使わない' },
      { id: 'AwsSolutions-EC29', reason: 'PoC の proxy は終了保護を付けない' },
      { id: 'AwsSolutions-CFR1', reason: 'PoC では地域の制限をかけない' },
      { id: 'AwsSolutions-CFR2', reason: 'PoC では WAF を置かない' },
      { id: 'AwsSolutions-CFR3', reason: 'PoC ではアクセスログを取らない' },
    ]);
  }
}
