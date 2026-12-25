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
import { egressLists, squidDomains } from './egress.js';

export interface NetworkStackProps extends StackProps {
  readonly cfg: PocConfig;
}

/**
 * VPC（proxy と EFS のサブネットと、VM だけのサブネット）、DNS Firewall、EFS、ソフトの置き場の S3（設計書 4-5）。
 * VM のサブネットには、インターネットへの経路がない。VM は、proxy の EC2 の Squid を通って、許可したホストにだけ出る（lib/egress.ts）。
 * インターフェイス型の VPC エンドポイントと NAT ゲートウェイは、時間で課金されるので置かない。Gateway の呼び出し元を VPC に限る
 * （aws:SourceVpce）のも、この理由で見送る。S3 には、無料のゲートウェイ型の VPC エンドポイントを使う。
 */
export class NetworkStack extends Stack {
  readonly vpc: ec2.Vpc;
  readonly fileSystem: efs.FileSystem;
  readonly artifactBucket: s3.Bucket;
  /** proxy の EC2 のセキュリティグループ。VM は、ここからの 80 だけを受け、ここの Squid にだけ出る。 */
  readonly proxySg: ec2.SecurityGroup;

  constructor(scope: Construct, id: string, props: NetworkStackProps) {
    super(scope, id, props);
    const { cfg } = props;

    this.vpc = new ec2.Vpc(this, 'Vpc', {
      ipAddresses: ec2.IpAddresses.cidr('10.18.0.0/16'),
      maxAzs: 1,
      natGateways: 0,
      // インターネットゲートウェイとルートは CDK が作る。公開 IP は、要る EC2（proxy）だけが起動時に指定して持つ
      subnetConfiguration: [
        { name: 'dev', subnetType: ec2.SubnetType.PUBLIC, cidrMask: 24, mapPublicIpOnLaunch: false },
        // VM だけを置く（10.18.1.0/24）。VM の IP は固定なので、自動で IP を取る EFS や proxy と分けて、ぶつからないようにする。
        // 外への経路を持たない
        { name: 'vm', subnetType: ec2.SubnetType.PRIVATE_ISOLATED, cidrMask: 24 },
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

    // --- DNS Firewall: 許可したドメインだけを引ける。DNS クエリに載せる持ち出しを塞ぐ。通信そのものは、経路と Squid が止める
    const lists = egressLists(cfg, this.region, this.account);
    const allow = new r53r.CfnFirewallDomainList(this, 'AllowDomains', {
      name: `${cfg.prefix}-allow`, domains: [...lists.read, ...lists.admin, ...lists.dnsOnly],
    });
    const all = new r53r.CfnFirewallDomainList(this, 'AllDomains', { name: `${cfg.prefix}-all`, domains: ['*'] });
    // 許可より先に拒否する
    const copilot = new r53r.CfnFirewallDomainList(this, 'CopilotDomains', { name: `${cfg.prefix}-copilot`, domains: lists.blocked });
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

    // --- proxy の EC2（Front スタック）のセキュリティグループ。論理 ID と説明は段階 2 のまま（変えると置き換えになる）。VM のグループが参照するので、ここに置く。
    // 受信は CloudFront からの 443 と、VM からの 3128 と 3130（Squid）。VM の分の規則は Users スタックが足す。送信は VM への 80 と、443（Squid の先と AWS）
    this.proxySg = new ec2.SecurityGroup(this, 'RelaySg', { vpc: this.vpc, allowAllOutbound: false, description: 'Relay nginx in front of the VMs' });
    const cfPrefixList = ec2.PrefixList.fromLookup(this, 'CloudFrontOrigin', { prefixListName: 'com.amazonaws.global.cloudfront.origin-facing' });
    this.proxySg.addIngressRule(ec2.Peer.prefixList(cfPrefixList.prefixListId), ec2.Port.tcp(443), 'CloudFront origin-facing');
    this.proxySg.addEgressRule(ec2.Peer.ipv4(this.vpc.vpcCidrBlock), ec2.Port.tcp(80), 'VMs');
    this.proxySg.addEgressRule(ec2.Peer.anyIpv4(), ec2.Port.tcp(443), 'Allowed hosts through Squid, S3 and AWS APIs');

    // --- ソフトの置き場。vm/ はデプロイ時に上げ、artifacts/ は scripts/stage-artifacts.sh が上げる
    this.artifactBucket = new s3.Bucket(this, 'Artifacts', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      enforceSSL: true,
      encryption: s3.BucketEncryption.S3_MANAGED,
      removalPolicy: RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
    });
    // S3 のエンドポイントは、この VPC で要るバケットの読み取りだけを通す。別の認証情報を持ち込んでも、ほかのバケットには書けない（E13）
    const s3Endpoint = this.vpc.node.findChild('S3') as ec2.GatewayVpcEndpoint;
    s3Endpoint.addToPolicy(new iam.PolicyStatement({
      principals: [new iam.AnyPrincipal()],
      actions: ['s3:GetObject', 's3:ListBucket'],
      resources: [this.artifactBucket.bucketArn, this.artifactBucket.arnForObjects('*')],
    }));
    s3Endpoint.addToPolicy(new iam.PolicyStatement({
      principals: [new iam.AnyPrincipal()],
      actions: ['s3:GetObject'],
      resources: [`arn:aws:s3:::al2023-repos-${this.region}-de612dc2/*`],
    }));
    new s3deploy.BucketDeployment(this, 'VmFiles', {
      destinationBucket: this.artifactBucket,
      destinationKeyPrefix: 'vm/',
      sources: [s3deploy.Source.asset(path.join(import.meta.dirname, '..', 'vm'))],
      prune: true,
    });
    // proxy の EC2 が起動のたびに取る設定。利用者の一覧は入れない（VM の IP は、nginx がプライベートゾーンで引く）
    const values: Record<string, string> = {
      DOMAIN_RE: cfg.domain.replaceAll('.', '\\.'), VM_ZONE: cfg.vmZone, PARAM_PREFIX: cfg.paramPrefix, EGRESS_LOG: `${cfg.prefix}-egress`,
      REGION: this.region, VM_CIDR: this.vpc.selectSubnets({ subnetGroupName: 'vm' }).subnets[0]!.ipv4CidrBlock,
      REPOS: cfg.githubRepos.join(' '), REPO_RE: cfg.githubRepos.map((r) => r.replaceAll('.', '\\.')).join('|'),
    };
    const proxyFile = (name: string) => s3deploy.Source.data(name,
      readFileSync(path.join(import.meta.dirname, '..', 'proxy', name), 'utf8').replace(/@([A-Z_]+)@/g, (_, key: string) => {
        if (!(key in values)) throw new Error(`proxy/${name} has an unknown placeholder: ${key}`);
        return values[key]!;
      }));
    new s3deploy.BucketDeployment(this, 'ProxyFiles', {
      destinationBucket: this.artifactBucket,
      destinationKeyPrefix: 'proxy/',
      sources: [...['nginx.conf', 'start.sh', 'squid.conf', 'cloudwatch-agent.json', 'git-token.py', 'git-auth.sh'].map(proxyFile),
        s3deploy.Source.data('read.txt', squidDomains(lists.read)),
        s3deploy.Source.data('admin.txt', squidDomains(lists.admin)),
        s3deploy.Source.data('blocked.txt', squidDomains(lists.blocked))],
      prune: true,
    });

    // --- EFS: ファイルシステムのポリシーで IAM を必須にする。アクセスポイントとロールは、登録用の Lambda が 1 人ずつ作る（Users スタック）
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
