import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync } from 'node:fs';
import * as path from 'node:path';
import { CfnOutput, Duration, RemovalPolicy, Stack, StackProps } from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as route53 from 'aws-cdk-lib/aws-route53';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import { acknowledge } from './nag.js';
import { Construct } from 'constructs';
import { PocConfig } from './config.js';
import { IdentityStack } from './identity-stack.js';
import { NetworkStack } from './network-stack.js';
import { VM_AMI_PARAM } from './image-stack.js';

export interface UsersStackProps extends StackProps {
  readonly cfg: PocConfig;
  readonly network: NetworkStack;
  readonly identity: IdentityStack;
}

/**
 * 登録用の Lambda のコード。Lambda に入っている boto3 には AssociateManagedLoginBranding がないので、版とハッシュを固定して同梱する。
 * uv があればそれで、なければ Docker で入れる。
 */
function usersCode(): lambda.Code {
  const dir = path.join(import.meta.dirname, '..', 'lambda', 'users');
  return lambda.Code.fromAsset(dir, { exclude: ['__pycache__'], bundling: {
    image: lambda.Runtime.PYTHON_3_13.bundlingImage,
    command: ['bash', '-c', 'pip install --require-hashes --no-compile -r requirements.txt -t /asset-output && cp index.py /asset-output/'],
    local: { tryBundle(out: string): boolean {
      if (spawnSync('uv', ['--version']).status !== 0) return false;
      execFileSync('uv', ['pip', 'install', '-q', '--python-version', '3.13', '--target', out, '--require-hashes',
        '-r', path.join(dir, 'requirements.txt')], { stdio: ['ignore', 'ignore', 'inherit'] });
      copyFileSync(path.join(dir, 'index.py'), path.join(out, 'index.py'));
      return true;
    } },
  } });
}

/**
 * 開発者の環境のうち、全員に共通の部品と、登録用の Lambda。
 * - 共通: VM の起動テンプレート、SG、VM のロールに付けるポリシー、VM の名前のプライベートゾーン、共通の設定。
 * - 1 人ずつ要るもの（ロール、アクセスポイント、クライアント、IP、設定）は、登録用の Lambda が作る（lambda/users/）。
 *   開発者を増やすのに、デプロイは要らない（scripts/user.sh）。
 */
export class UsersStack extends Stack {
  constructor(scope: Construct, id: string, props: UsersStackProps) {
    super(scope, id, props);
    const { cfg, network, identity } = props;
    const project = 'gekko18-poc';
    const param = (name: string) => `arn:aws:ssm:${this.region}:${this.account}:parameter${cfg.paramPrefix}${name}`;

    // ---------------- VM の権限（全員に共通） ----------------
    // ロールのタグ gekko-user（利用者名）と gekko-ap（EFS のアクセスポイントの ARN）で、自分の分だけに絞る。タグは登録用の Lambda が付け、
    // VM のロールは自分のタグを変えられない。ロールの認証情報は AI も IMDS から読めるので、Bedrock も AWS の操作も付けない（設計書 4-3）
    const vmPolicy = new iam.ManagedPolicy(this, 'VmPolicy', {
      managedPolicyName: `${cfg.prefix}-vm`,
      description: 'Developer VMs. Limited to the own settings and files by the tags of each role.',
      statements: [
        new iam.PolicyStatement({
          actions: ['ssm:GetParameter'],
          resources: [param('/users/${aws:PrincipalTag/gekko-user}/*'), param('/common'), param('/gateway/*'), param('/egress-ca')],
        }),
        new iam.PolicyStatement({
          actions: ['elasticfilesystem:ClientMount', 'elasticfilesystem:ClientWrite'],
          resources: [network.fileSystem.fileSystemArn],
          conditions: { StringEquals: { 'elasticfilesystem:AccessPointArn': '${aws:PrincipalTag/gekko-ap}' } },
        }),
        new iam.PolicyStatement({
          actions: ['s3:GetObject', 's3:ListBucket'],
          resources: [network.artifactBucket.bucketArn, network.artifactBucket.arnForObjects('*')],
        }),
        // CloudWatch agent が Claude Code のメトリクスを送る（C48）。AI も使えるので、ログとトレースの書き込みは付けない
        new iam.PolicyStatement({ actions: ['cloudwatch:PutMetricData'], resources: ['*'] }),
        // 管理者が SSM で入るための最小の権限。AWS 管理ポリシー AmazonSSMManagedInstanceCore は、アカウントのすべての
        // SSM パラメーターの読み取りを許すので使わない（C31、C51）
        new iam.PolicyStatement({
          actions: ['ssm:UpdateInstanceInformation', 'ssmmessages:CreateControlChannel', 'ssmmessages:CreateDataChannel',
            'ssmmessages:OpenControlChannel', 'ssmmessages:OpenDataChannel'],
          resources: ['*'],
        }),
      ],
    });

    // ---------------- VM の起動テンプレートと SG（全員に共通） ----------------
    // 受信は proxy の nginx からだけ。同じグループどうしも許さない（VM どうしの通信を禁じる。C21）。
    // 送信は、Squid、S3 のエンドポイント、EFS だけ。サブネットにも、外への経路はない
    const sg = new ec2.SecurityGroup(this, 'VmSg', { vpc: network.vpc, allowAllOutbound: false, description: 'Developer VMs' });
    sg.addIngressRule(network.proxySg, ec2.Port.tcp(80), 'nginx on the proxy');
    sg.addEgressRule(network.proxySg, ec2.Port.tcp(3128), 'Squid on the proxy');
    sg.addEgressRule(network.proxySg, ec2.Port.tcp(3130), 'Squid on the proxy, for root and the token proxy');
    const s3PrefixList = ec2.PrefixList.fromLookup(this, 'S3Prefixes', { prefixListName: `com.amazonaws.${this.region}.s3` });
    sg.addEgressRule(ec2.Peer.prefixList(s3PrefixList.prefixListId), ec2.Port.tcp(443), 'S3 gateway endpoint');
    sg.addEgressRule(ec2.Peer.ipv4(network.vpc.vpcCidrBlock), ec2.Port.tcp(2049), 'EFS');

    new ec2.CfnSecurityGroupIngress(this, 'SquidFromVms', {
      groupId: network.proxySg.securityGroupId, sourceSecurityGroupId: sg.securityGroupId,
      ipProtocol: 'tcp', fromPort: 3128, toPort: 3128, description: 'Squid for the developer VMs',
    });
    // VM の中のどのユーザーが使えるかは、VM の iptables が決める（vm/bootstrap.sh）
    new ec2.CfnSecurityGroupIngress(this, 'AdminSquidFromVms', {
      groupId: network.proxySg.securityGroupId, sourceSecurityGroupId: sg.securityGroupId,
      ipProtocol: 'tcp', fromPort: 3130, toPort: 3130, description: 'Squid for the system services of the developer VMs',
    });

    const userData = ec2.UserData.forLinux();
    const template = new ec2.LaunchTemplate(this, 'VmTemplate', {
      launchTemplateName: `${cfg.prefix}-vm`,
      instanceType: new ec2.InstanceType(cfg.instanceType),
      // 焼いた AMI は、Image Builder が SSM に書いた ID を起動のたびに読む。plain は焼いていない AL2023 で、bootstrap.sh が bake.sh も動かす
      machineImage: cfg.vmImage === 'baked'
        ? ec2.MachineImage.resolveSsmParameterAtLaunch(VM_AMI_PARAM)
        : ec2.MachineImage.latestAmazonLinux2023(),
      userData,
      blockDevices: [{ deviceName: '/dev/xvda', volume: ec2.BlockDeviceVolume.ebs(30, { encrypted: true, volumeType: ec2.EbsDeviceVolumeType.GP3 }) }],
      // VM の中からの shutdown は終了（terminate）にする。code-server が止まると VM を消す（設計書 4-3）
      instanceInitiatedShutdownBehavior: ec2.InstanceInitiatedShutdownBehavior.TERMINATE,
      requireImdsv2: true,
      httpPutResponseHopLimit: 1,
      // VM は、自分が誰の環境かを Owner タグで知る。違う値でも、ロールのタグと合わない設定と EFS には届かない
      instanceMetadataTags: true,
      // 高負荷が続いたときの追加課金を避ける（unlimited にしない）
      cpuCredits: ec2.CpuCredits.STANDARD,
      // 1 回限りのスポット。回収されたら終了する。作業領域は EFS に残り、次の起動で戻る
      ...(cfg.spot ? { spotOptions: { requestType: ec2.SpotRequestType.ONE_TIME, interruptionBehavior: ec2.SpotInstanceInterruption.TERMINATE } } : {}),
    });
    userData.addCommands(
      'set -euxo pipefail',
      // 起動処理が途中で止まると、エディターは始まらず、無操作で終了する仕組みも効かない。30 分後に code-server が動いていなければ、VM を終了する。
      // 調べるために残すときは、root で /etc/gekko/keep-vm を作る（vm/systemd/gekko-code-server.service と同じ）
      "systemd-run --unit=gekko-boot-limit --on-active=30min /bin/sh -c 'systemctl is-active --quiet gekko-code-server || [ -e /etc/gekko/keep-vm ] || systemctl poweroff'",
      'install -d -m 700 /opt/gekko',
      `for i in $(seq 1 60); do aws s3 cp --recursive --region ${this.region} s3://${network.artifactBucket.bucketName}/vm/ /opt/gekko/vm/ && break; sleep 10; done`,
      'test -f /opt/gekko/vm/bootstrap.sh',
      `GEKKO_REGION=${this.region} GEKKO_PARAMS=${cfg.paramPrefix} GEKKO_BUCKET=${network.artifactBucket.bucketName} GEKKO_PROXY=${cfg.egressName}:3128 GEKKO_ADMIN_PROXY=${cfg.egressName}:3130 ` +
        'bash /opt/gekko/vm/bootstrap.sh > /var/log/gekko-bootstrap.log 2>&1',
    );

    // 全員に共通の設定。VM と Web function が読む（秘密は入れない）。変えても、登録のやり直しは要らない
    new ssm.StringParameter(this, 'Common', {
      parameterName: `${cfg.paramPrefix}/common`,
      stringValue: this.toJsonString({
        domain: cfg.domain,
        cognito_domain: identity.domainUrl,
        scopes: `openid ${identity.gatewayScope}`,
        efs_id: network.fileSystem.fileSystemId,
        idle_timeout_seconds: cfg.idleTimeoutMinutes * 60,
        template_id: template.launchTemplateId,
        subnet_id: network.vpc.selectSubnets({ subnetGroupName: 'vm' }).subnetIds[0],
        sg_id: sg.securityGroupId,
      }),
    });

    // ---------------- VM の名前 ----------------
    // proxy の nginx が、要求のたびに <利用者>.<vmZone> を引いて VM に渡す
    const zone = new route53.PrivateHostedZone(this, 'VmZone', { vpc: network.vpc, zoneName: cfg.vmZone });
    // 登録のない名前は文書用の IP を返す。「ない」という答えだと DNS に長く残り、登録した直後に使えないことがある
    new route53.ARecord(this, 'Unregistered', {
      zone, recordName: `*.${cfg.vmZone}`, ttl: Duration.seconds(10), target: route53.RecordTarget.fromIpAddresses('192.0.2.1'),
    });

    // VM から見た Squid。proxy の EC2 にある
    const proxyIp = route53.RecordTarget.fromIpAddresses(ssm.StringParameter.valueForStringParameter(this, `${cfg.paramPrefix}/proxy-private-ip`));
    new route53.ARecord(this, 'Egress', { zone, recordName: cfg.egressName, ttl: Duration.seconds(60), target: proxyIp });

    // ---------------- 登録用の Lambda ----------------
    const rolePath = `/${cfg.prefix}/vm/`;
    const fn = new lambda.Function(this, 'Users', {
      functionName: `${cfg.prefix}-users`,
      description: 'Add and remove developers. Administrators only.',
      runtime: lambda.Runtime.PYTHON_3_13,
      architecture: lambda.Architecture.ARM_64,
      handler: 'index.handler',
      code: usersCode(),
      timeout: Duration.seconds(90),
      memorySize: 512,
      environment: {
        PROJECT_TAG: project, PARAM_PREFIX: cfg.paramPrefix, NAME_PREFIX: `${cfg.prefix}-vm`, ROLE_PATH: rolePath,
        USER_POOL_ID: identity.userPool.userPoolId, BRANDING_ID: identity.brandingId,
        SCOPES: `openid ${identity.gatewayScope}`, ACCESS_TOKEN_MINUTES: String(cfg.accessTokenMinutes),
        FILE_SYSTEM_ID: network.fileSystem.fileSystemId, VM_POLICY_ARN: vmPolicy.managedPolicyArn,
        VM_ZONE_ID: zone.hostedZoneId, VM_ZONE_NAME: cfg.vmZone, DOMAIN: cfg.domain,
        // VM だけのサブネット 10.18.1.0/24 のうち、AWS が使う分と先頭の数個を除く
        IP_FIRST: '10.18.1.11', IP_LAST: '10.18.1.254',
      },
      logGroup: new logs.LogGroup(this, 'UsersLogs', { retention: logs.RetentionDays.ONE_MONTH, removalPolicy: RemovalPolicy.DESTROY }),
    });
    const allow = (actions: string[], resources: string[], conditions?: Record<string, Record<string, unknown>>) =>
      fn.addToRolePolicy(new iam.PolicyStatement({ actions, resources, conditions }));
    const roles = `arn:aws:iam::${this.account}:role${rolePath}*`;
    // 作れるロールの上限は、VM のポリシーと同じ。boundary を外す権限も、別のポリシーを付ける権限も与えない
    allow(['iam:CreateRole'], [roles], { StringEquals: { 'iam:PermissionsBoundary': vmPolicy.managedPolicyArn } });
    allow(['iam:AttachRolePolicy', 'iam:DetachRolePolicy'], [roles], { ArnEquals: { 'iam:PolicyARN': vmPolicy.managedPolicyArn } });
    allow(['iam:TagRole', 'iam:DeleteRole'], [roles]);
    // まだないものを調べるとき、IAM は path のない ARN で判定する。読み取りだけを、path なしの名前にも許す
    allow(['iam:GetRole', 'iam:GetInstanceProfile'], ['role', 'instance-profile'].flatMap((t) =>
      [`arn:aws:iam::${this.account}:${t}${rolePath}*`, `arn:aws:iam::${this.account}:${t}/${cfg.prefix}-vm-*`]));
    // インスタンスプロファイルにロールを入れるのに要る
    allow(['iam:PassRole'], [roles], { StringEquals: { 'iam:PassedToService': 'ec2.amazonaws.com' } });
    allow(['iam:CreateInstanceProfile', 'iam:TagInstanceProfile', 'iam:DeleteInstanceProfile',
      'iam:AddRoleToInstanceProfile', 'iam:RemoveRoleFromInstanceProfile'], [`arn:aws:iam::${this.account}:instance-profile${rolePath}*`]);
    const accessPoints = `arn:aws:elasticfilesystem:${this.region}:${this.account}:access-point/*`;
    allow(['elasticfilesystem:CreateAccessPoint', 'elasticfilesystem:DescribeAccessPoints'], [network.fileSystem.fileSystemArn, accessPoints]);
    // 作るときのタグ付けは、まだないアクセスポイントではなく、ファイルシステムに対して判定される
    allow(['elasticfilesystem:TagResource'], [network.fileSystem.fileSystemArn, accessPoints], { StringEquals: { 'elasticfilesystem:CreateAction': 'CreateAccessPoint' } });
    allow(['elasticfilesystem:DeleteAccessPoint'], [accessPoints], { StringLike: { 'aws:ResourceTag/gekko-user': '*' } });
    allow(['cognito-idp:AdminGetUser', 'cognito-idp:AdminCreateUser', 'cognito-idp:AdminEnableUser', 'cognito-idp:AdminDisableUser',
      'cognito-idp:AdminUserGlobalSignOut', 'cognito-idp:ListUserPoolClients', 'cognito-idp:CreateUserPoolClient',
      'cognito-idp:DeleteUserPoolClient', 'cognito-idp:AssociateManagedLoginBranding'], [identity.userPool.userPoolArn]);
    allow(['ssm:GetParameter', 'ssm:PutParameter', 'ssm:DeleteParameter', 'ssm:GetParametersByPath'],
      ['/users', '/users/*', '/ips', '/ips/*'].map(param));
    allow(['route53:ChangeResourceRecordSets'], [zone.hostedZoneArn]);
    allow(['ec2:DescribeInstances'], ['*']);
    allow(['ec2:TerminateInstances'], [`arn:aws:ec2:${this.region}:${this.account}:instance/*`],
      { StringEquals: { 'aws:ResourceTag/project': project }, StringLike: { 'aws:ResourceTag/Owner': '*' } });

    new CfnOutput(this, 'UsersFunction', { value: fn.functionName });

    acknowledge(this, [
      { id: 'AwsSolutions-IAM5', reason: 'VM のポリシーはロールのタグで自分の分に絞る。登録用の Lambda は、決まった path と接頭辞の下だけを作り、消す。Describe、PutMetricData、SSM のセッションの API はリソースで絞れない' },
      { id: 'AwsSolutions-IAM4', reason: 'Lambda がログを書くための AWS 管理のポリシー' },
      { id: 'AwsSolutions-L1', reason: 'ほかの Lambda と同じ Python 3.13 を使う' },
    ]);
  }
}
