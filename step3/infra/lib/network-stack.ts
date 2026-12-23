import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import { CfnOutput, RemovalPolicy, Stack, StackProps } from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as efs from 'aws-cdk-lib/aws-efs';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as r53r from 'aws-cdk-lib/aws-route53resolver';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as s3deploy from 'aws-cdk-lib/aws-s3-deployment';
import { acknowledge } from './nag.js';
import { Construct } from 'constructs';
import { PocConfig } from './config.js';

export interface NetworkStackProps extends StackProps {
  readonly cfg: PocConfig;
}

/**
 * 利用者ごとに、VM のロールと EFS のアクセスポイントをここで作る。
 * ロールは、EFS のポリシーと循環しないように、ここに置く。
 */
export interface UserBase {
  readonly role: iam.Role;
  readonly accessPoint: efs.AccessPoint;
}

/**
 * VPC（proxy と EFS のサブネットと、VM だけのサブネット）、DNS Firewall、EFS、ソフトの置き場の S3（設計書 4-5）。
 * VM は、起動時に自動で割り当てる公開 IP でインターネットに出る。インターフェイス型の VPC エンドポイントと NAT ゲートウェイは、
 * 時間で課金されるので置かない。Gateway の呼び出し元を VPC に限る（aws:SourceVpce）のも、この理由で見送る。
 * S3 には、無料のゲートウェイ型の VPC エンドポイントを使う。
 */
export class NetworkStack extends Stack {
  readonly vpc: ec2.Vpc;
  readonly fileSystem: efs.FileSystem;
  readonly artifactBucket: s3.Bucket;
  /** proxy の EC2 のセキュリティグループ。VM は、ここからの 80 だけを受ける（設計書 4-5）。 */
  readonly proxySg: ec2.SecurityGroup;
  readonly users: Record<string, UserBase> = {};

  constructor(scope: Construct, id: string, props: NetworkStackProps) {
    super(scope, id, props);
    const { cfg } = props;

    this.vpc = new ec2.Vpc(this, 'Vpc', {
      ipAddresses: ec2.IpAddresses.cidr('10.18.0.0/16'),
      maxAzs: 1,
      natGateways: 0,
      // インターネットゲートウェイとルートは CDK が作る。公開 IP は、要る EC2（VM）だけが起動時に指定して持つ
      subnetConfiguration: [
        { name: 'dev', subnetType: ec2.SubnetType.PUBLIC, cidrMask: 24, mapPublicIpOnLaunch: false },
        // VM だけを置く（10.18.1.0/24）。VM の IP は固定なので、自動で IP を取る EFS や proxy と分けて、ぶつからないようにする。
        // 山 2 で、外への経路をなくす
        { name: 'vm', subnetType: ec2.SubnetType.PUBLIC, cidrMask: 24, mapPublicIpOnLaunch: false },
      ],
      // AL2023 のリポジトリと、ソフトの置き場に届ける
      gatewayEndpoints: { S3: { service: ec2.GatewayVpcEndpointAwsService.S3 } },
    });

    // --- 通信の記録（C33）。Gateway を通らない通信は、宛先の IP（Flow Logs）と名前（DNS のクエリログ）だけが残る（設計書 6 章）
    const logGroup = (id: string) => new logs.LogGroup(this, id, { retention: logs.RetentionDays.ONE_WEEK, removalPolicy: RemovalPolicy.DESTROY });
    this.vpc.addFlowLog('FlowLog', {
      destination: ec2.FlowLogDestination.toCloudWatchLogs(logGroup('FlowLogs')),
      trafficType: ec2.FlowLogTrafficType.ALL,
      maxAggregationInterval: ec2.FlowLogMaxAggregationInterval.ONE_MINUTE,
    });
    const dnsLog = new r53r.CfnResolverQueryLoggingConfig(this, 'DnsLog', {
      name: `${cfg.prefix}-dns`, destinationArn: logGroup('DnsLogs').logGroupArn,
    });
    new r53r.CfnResolverQueryLoggingConfigAssociation(this, 'DnsLogAssoc', {
      resolverQueryLogConfigId: dnsLog.attrId, resourceId: this.vpc.vpcId,
    });

    // --- DNS Firewall: 許可したドメインだけを引ける。DNS クエリに載せる持ち出しを塞ぐ。IP の直接指定は止めない（設計書 6 章）
    const allow = new r53r.CfnFirewallDomainList(this, 'AllowDomains', {
      name: `${cfg.prefix}-allow`,
      domains: [
        'amazonaws.com', '*.amazonaws.com', '*.compute.internal',
        'amazoncognito.com', '*.amazoncognito.com', // サインインとトークンの取り直し
        'api.aws', '*.api.aws', // AWS の新しい形のエンドポイント
        'github.com', '*.github.com', '*.githubusercontent.com', // git（4-12）
        'registry.npmjs.org', 'pypi.org', 'files.pythonhosted.org', // パッケージ
        'docker.io', '*.docker.io', '*.docker.com', // rootless Docker のイメージ（4-10）
      ],
    });
    const all = new r53r.CfnFirewallDomainList(this, 'AllDomains', { name: `${cfg.prefix}-all`, domains: ['*'] });
    // GitHub Copilot の宛先。*.githubusercontent.com を許可しているので、許可より先に拒否する。
    // GitHub の MCP サーバー（api.githubcopilot.com）は Gateway が AWS の側から呼ぶので、ここでは要らない
    const copilot = new r53r.CfnFirewallDomainList(this, 'CopilotDomains', {
      name: `${cfg.prefix}-copilot`,
      domains: ['githubcopilot.com', '*.githubcopilot.com', 'copilot-proxy.githubusercontent.com', 'copilot-telemetry.githubusercontent.com'],
    });
    const ruleGroup = new r53r.CfnFirewallRuleGroup(this, 'DnsRules', {
      name: `${cfg.prefix}-dns`,
      firewallRules: [
        { firewallDomainListId: copilot.attrId, priority: 50, action: 'BLOCK', blockResponse: 'NXDOMAIN' },
        // 許可したドメインが CNAME で指す先（CDN など）も通す。既定では CNAME の先も許可リストと照らし、
        // auth.docker.io（→ *.cdn.cloudflare.net）のように、許可したドメインでも引けなくなる
        { firewallDomainListId: allow.attrId, priority: 100, action: 'ALLOW', firewallDomainRedirectionAction: 'TRUST_REDIRECTION_DOMAIN' },
        { firewallDomainListId: all.attrId, priority: 200, action: 'BLOCK', blockResponse: 'NXDOMAIN' },
      ],
    });
    new r53r.CfnFirewallRuleGroupAssociation(this, 'DnsRulesAssoc', {
      firewallRuleGroupId: ruleGroup.attrId,
      vpcId: this.vpc.vpcId,
      priority: 101,
      name: `${cfg.prefix}-dns`,
    });

    // --- proxy の EC2（Front スタック）のセキュリティグループ。段階 2 の中継から引き継ぐ（論理 ID と説明を変えると置き換えになる）。VM のグループが参照するので、ここに置く。
    // 受信は CloudFront からの 443 だけ。送信は VM への 80 と、443（S3 と ACM の公開エンドポイント。proxy は公開 IP で出る）
    this.proxySg = new ec2.SecurityGroup(this, 'RelaySg', { vpc: this.vpc, allowAllOutbound: false, description: 'Relay nginx in front of the VMs' });
    const cfPrefixList = ec2.PrefixList.fromLookup(this, 'CloudFrontOrigin', { prefixListName: 'com.amazonaws.global.cloudfront.origin-facing' });
    this.proxySg.addIngressRule(ec2.Peer.prefixList(cfPrefixList.prefixListId), ec2.Port.tcp(443), 'CloudFront origin-facing');
    this.proxySg.addEgressRule(ec2.Peer.ipv4(this.vpc.vpcCidrBlock), ec2.Port.tcp(80), 'VMs');
    this.proxySg.addEgressRule(ec2.Peer.anyIpv4(), ec2.Port.tcp(443), 'S3 and ACM (AL2023 repositories, artifacts, certificate export)');

    // --- ソフトの置き場。vm/ はデプロイ時に上げ、artifacts/ は scripts/stage-artifacts.sh が上げる
    this.artifactBucket = new s3.Bucket(this, 'Artifacts', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      enforceSSL: true,
      encryption: s3.BucketEncryption.S3_MANAGED,
      removalPolicy: RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
    });
    new s3deploy.BucketDeployment(this, 'VmFiles', {
      destinationBucket: this.artifactBucket,
      destinationKeyPrefix: 'vm/',
      sources: [s3deploy.Source.asset(path.join(import.meta.dirname, '..', 'vm'))],
      prune: true,
    });
    // proxy の EC2 が起動のたびに取る設定。VM の振り分け先は、利用者ごとの固定の IP を書き込む
    const proxyFile = (name: string) => readFileSync(path.join(import.meta.dirname, '..', 'proxy', name), 'utf8');
    const vmMap = cfg.users.map((u) => `    ${u}.${cfg.domain} ${cfg.vmIps[u]};`).join('\n');
    new s3deploy.BucketDeployment(this, 'ProxyFiles', {
      destinationBucket: this.artifactBucket,
      destinationKeyPrefix: 'proxy/',
      sources: [s3deploy.Source.data('nginx.conf', proxyFile('nginx.conf').replace('__VM_MAP__', vmMap)),
        s3deploy.Source.data('start.sh', proxyFile('start.sh'))],
      prune: true,
    });

    // --- EFS: ファイルシステムのポリシーで IAM を必須にし、利用者ごとのロールに自分のアクセスポイントだけを許す
    const efsSg = new ec2.SecurityGroup(this, 'EfsSg', { vpc: this.vpc, allowAllOutbound: false, description: 'EFS mount targets' });
    efsSg.addIngressRule(ec2.Peer.ipv4(this.vpc.vpcCidrBlock), ec2.Port.tcp(2049), 'NFS from the VPC');
    this.fileSystem = new efs.FileSystem(this, 'Work', {
      vpc: this.vpc,
      vpcSubnets: { subnetGroupName: 'dev' },
      securityGroup: efsSg,
      encrypted: true,
      removalPolicy: RemovalPolicy.DESTROY,
      // 匿名の（IAM を使わない）マウントを拒否する。許可は各ロールの ID ベースのポリシーで決まる
      fileSystemPolicy: new iam.PolicyDocument({
        statements: [new iam.PolicyStatement({
          principals: [new iam.AccountRootPrincipal()],
          actions: ['elasticfilesystem:ClientMount', 'elasticfilesystem:ClientWrite'],
          resources: ['*'],
          conditions: { Bool: { 'aws:SecureTransport': 'true' } },
        })],
      }),
    });

    // 自動バックアップは使わない。1 日 1 回で、push していない直前の変更には効かず、復元には管理者の操作が要る（設計書 9 章）。
    // プロパティを消すだけでは前の設定が残りうるので、無効を明示する
    (this.fileSystem.node.defaultChild as efs.CfnFileSystem).backupPolicy = { status: 'DISABLED' };

    for (const user of cfg.users) {
      const accessPoint = this.fileSystem.addAccessPoint(`Ap-${user}`, {
        path: `/users/${user}`,
        posixUser: { uid: '2000', gid: '2000' },
        createAcl: { ownerUid: '2000', ownerGid: '2000', permissions: '750' },
      });
      const role = new iam.Role(this, `VmRole-${user}`, {
        assumedBy: new iam.ServicePrincipal('ec2.amazonaws.com'),
        description: `VM role of ${user}. SSM, logs, and EFS only. No Bedrock or other AWS permissions.`,
      });
      // 管理者が SSM で入るための最小の権限。AWS 管理ポリシー AmazonSSMManagedInstanceCore は、アカウントのすべての
      // SSM パラメーターの読み取りを許すので使わない。ロールの認証情報は AI も IMDS から読める（C31、C51）
      role.addToPolicy(new iam.PolicyStatement({
        actions: ['ssm:UpdateInstanceInformation', 'ssmmessages:CreateControlChannel', 'ssmmessages:CreateDataChannel',
          'ssmmessages:OpenControlChannel', 'ssmmessages:OpenDataChannel'],
        resources: ['*'],
      }));
      role.addToPolicy(new iam.PolicyStatement({
        actions: ['elasticfilesystem:ClientMount', 'elasticfilesystem:ClientWrite'],
        resources: [this.fileSystem.fileSystemArn],
        conditions: { StringEquals: { 'elasticfilesystem:AccessPointArn': accessPoint.accessPointArn } },
      }));
      this.users[user] = { role, accessPoint };
      acknowledge(role, [
        { id: 'AwsSolutions-IAM5', reason: 'SSM のセッションの API はリソースで絞れない。devenv スタックで、自分の SSM パラメーターと S3 の接頭辞に限って足す' },
      ]);
    }

    new CfnOutput(this, 'ArtifactBucketName', { value: this.artifactBucket.bucketName });

    acknowledge(this, [
      { id: 'AwsSolutions-EC23', reason: 'EFS の受信は VPC の CIDR からだけで、0.0.0.0/0 ではない（CIDR がトークンのため検査できない）' },
      { id: 'AwsSolutions-S1', reason: 'ソフトの置き場はアクセスログを取らない（PoC）' },
      { id: 'AwsSolutions-IAM4', reason: 'CDK が作る補助の Lambda（BucketDeployment、自動削除）の管理用ポリシー' },
      { id: 'AwsSolutions-IAM5', reason: 'CDK が作る補助の Lambda（BucketDeployment）の権限' },
      { id: 'AwsSolutions-L1', reason: 'CDK が作る補助の Lambda のランタイム' },
    ]);
  }
}
