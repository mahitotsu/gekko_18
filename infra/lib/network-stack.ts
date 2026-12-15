import * as path from 'node:path';
import { CfnOutput, RemovalPolicy, Stack, StackProps } from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as efs from 'aws-cdk-lib/aws-efs';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as r53r from 'aws-cdk-lib/aws-route53resolver';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as s3deploy from 'aws-cdk-lib/aws-s3-deployment';
import { acknowledge } from './nag.js';
import { Construct } from 'constructs';
import { PocConfig } from './config.js';

export interface NetworkStackProps extends StackProps {
  readonly cfg: PocConfig;
}

/** 利用者ごとに、VM のロールと EFS のアクセスポイントをここで作る（EFS のポリシーと循環しないように）。 */
export interface UserBase {
  readonly role: iam.Role;
  readonly accessPoint: efs.AccessPoint;
}

/**
 * VPC（分離サブネット 1 つ）、VPC endpoint、DNS Firewall、EFS、ソフトの置き場の S3。
 * インターネットゲートウェイは CloudFront の VPC origin の条件なので VPC に付けるが、ルートは作らない。
 */
export class NetworkStack extends Stack {
  readonly vpc: ec2.Vpc;
  readonly gatewayEndpoint: ec2.InterfaceVpcEndpoint;
  readonly fileSystem: efs.FileSystem;
  readonly artifactBucket: s3.Bucket;
  readonly users: Record<string, UserBase> = {};

  constructor(scope: Construct, id: string, props: NetworkStackProps) {
    super(scope, id, props);
    const { cfg } = props;

    this.vpc = new ec2.Vpc(this, 'Vpc', {
      ipAddresses: ec2.IpAddresses.cidr('10.18.0.0/16'),
      maxAzs: 1,
      natGateways: 0,
      subnetConfiguration: [{ name: 'dev', subnetType: ec2.SubnetType.PRIVATE_ISOLATED, cidrMask: 24 }],
      // AL2023 のリポジトリと、ソフトの置き場に届ける
      gatewayEndpoints: { S3: { service: ec2.GatewayVpcEndpointAwsService.S3 } },
    });
    // CloudFront の VPC origin は、VPC にインターネットゲートウェイが付いていることを求める。経路は作らない。
    const igw = new ec2.CfnInternetGateway(this, 'Igw');
    new ec2.CfnVPCGatewayAttachment(this, 'IgwAttach', { vpcId: this.vpc.vpcId, internetGatewayId: igw.ref });

    // --- VPC endpoint（Bedrock の endpoint は置かない。AI が Gateway を迂回できないように）
    const endpointSg = new ec2.SecurityGroup(this, 'EndpointSg', { vpc: this.vpc, allowAllOutbound: false, description: 'VPC endpoints' });
    endpointSg.addIngressRule(ec2.Peer.ipv4(this.vpc.vpcCidrBlock), ec2.Port.tcp(443), 'HTTPS from the VPC');
    const iface = (name: string, service: ec2.IInterfaceVpcEndpointService) =>
      this.vpc.addInterfaceEndpoint(name, { service, privateDnsEnabled: true, securityGroups: [endpointSg] });
    this.gatewayEndpoint = iface('AgentCoreGateway', new ec2.InterfaceVpcEndpointService(`com.amazonaws.${this.region}.bedrock-agentcore.gateway`, 443));
    const A = ec2.InterfaceVpcEndpointAwsService;
    iface('Ssm', A.SSM);
    iface('SsmMessages', A.SSM_MESSAGES);
    iface('Ec2Messages', A.EC2_MESSAGES);
    iface('SecretsManager', A.SECRETS_MANAGER);
    // PoC では、時間課金を減らすため CodeArtifact、ECR、Logs の endpoint を置かない。
    // Claude Code などは手元で固めて S3 から入れる（scripts/stage-artifacts.sh）。

    // --- DNS Firewall: AWS のドメインと VPC の内部名だけを引ける。DNS を使った持ち出しを塞ぐ
    const allow = new r53r.CfnFirewallDomainList(this, 'AllowDomains', {
      name: `${cfg.prefix}-allow`,
      domains: ['amazonaws.com', '*.amazonaws.com', '*.compute.internal'],
    });
    const all = new r53r.CfnFirewallDomainList(this, 'AllDomains', { name: `${cfg.prefix}-all`, domains: ['*'] });
    const ruleGroup = new r53r.CfnFirewallRuleGroup(this, 'DnsRules', {
      name: `${cfg.prefix}-dns`,
      firewallRules: [
        { firewallDomainListId: allow.attrId, priority: 100, action: 'ALLOW' },
        { firewallDomainListId: all.attrId, priority: 200, action: 'BLOCK', blockResponse: 'NXDOMAIN' },
      ],
    });
    new r53r.CfnFirewallRuleGroupAssociation(this, 'DnsRulesAssoc', {
      firewallRuleGroupId: ruleGroup.attrId,
      vpcId: this.vpc.vpcId,
      priority: 101,
      name: `${cfg.prefix}-dns`,
    });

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

    // --- EFS: ファイルシステムのポリシーで IAM を必須にし、利用者ごとのロールに自分のアクセスポイントだけを許す
    const efsSg = new ec2.SecurityGroup(this, 'EfsSg', { vpc: this.vpc, allowAllOutbound: false, description: 'EFS mount targets' });
    efsSg.addIngressRule(ec2.Peer.ipv4(this.vpc.vpcCidrBlock), ec2.Port.tcp(2049), 'NFS from the VPC');
    this.fileSystem = new efs.FileSystem(this, 'Work', {
      vpc: this.vpc,
      securityGroup: efsSg,
      encrypted: true,
      enableAutomaticBackups: true,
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

    for (const user of cfg.users) {
      const accessPoint = this.fileSystem.addAccessPoint(`Ap-${user}`, {
        path: `/users/${user}`,
        posixUser: { uid: '2000', gid: '2000' },
        createAcl: { ownerUid: '2000', ownerGid: '2000', permissions: '750' },
      });
      const role = new iam.Role(this, `VmRole-${user}`, {
        assumedBy: new iam.ServicePrincipal('ec2.amazonaws.com'),
        description: `VM role of ${user}. No Bedrock permissions.`,
        managedPolicies: [iam.ManagedPolicy.fromAwsManagedPolicyName('AmazonSSMManagedInstanceCore')],
      });
      role.addToPolicy(new iam.PolicyStatement({
        actions: ['elasticfilesystem:ClientMount', 'elasticfilesystem:ClientWrite'],
        resources: [this.fileSystem.fileSystemArn],
        conditions: { StringEquals: { 'elasticfilesystem:AccessPointArn': accessPoint.accessPointArn } },
      }));
      this.users[user] = { role, accessPoint };
      acknowledge(role, [
        { id: 'AwsSolutions-IAM4', reason: 'SSM の管理用ポリシーは PoC で VM に入るために使う' },
        { id: 'AwsSolutions-IAM5', reason: 'devenv スタックで、自分の SSM パラメーターと S3 の接頭辞に限って足す' },
      ]);
    }

    new CfnOutput(this, 'ArtifactBucketName', { value: this.artifactBucket.bucketName });
    new CfnOutput(this, 'GatewayVpceId', { value: this.gatewayEndpoint.vpcEndpointId });

    acknowledge(this, [
      { id: 'AwsSolutions-EC23', reason: '受信は VPC の CIDR からだけで、0.0.0.0/0 ではない（CIDR がトークンのため検査できない）' },
      { id: 'AwsSolutions-VPC7', reason: 'PoC では VPC のフローログを取らない' },
      { id: 'AwsSolutions-S1', reason: 'ソフトの置き場はアクセスログを取らない（PoC）' },
      { id: 'AwsSolutions-IAM4', reason: 'CDK が作る補助の Lambda（BucketDeployment、自動削除）の管理用ポリシー' },
      { id: 'AwsSolutions-IAM5', reason: 'CDK が作る補助の Lambda（BucketDeployment）の権限' },
      { id: 'AwsSolutions-L1', reason: 'CDK が作る補助の Lambda のランタイム' },
    ]);
  }
}
