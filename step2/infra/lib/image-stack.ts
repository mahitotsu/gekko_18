import { CfnOutput, Stack, StackProps } from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as imagebuilder from 'aws-cdk-lib/aws-imagebuilder';
import { acknowledge } from './nag.js';
import { Construct } from 'constructs';
import { PocConfig } from './config.js';
import { NetworkStack } from './network-stack.js';

export interface ImageStackProps extends StackProps {
  readonly cfg: PocConfig;
  readonly network: NetworkStack;
}

/**
 * 起動テンプレートが読む、焼いた AMI の ID。Image Builder だけが書く（CloudFormation では作らない）。
 * Image Builder のサービスリンクロールが書けるのは /imagebuilder/ の下だけなので、その下に置く。
 */
export const VM_AMI_PARAM = '/imagebuilder/gekko18/vm-ami';

/**
 * VM の AMI を Image Builder で作る（段階 2 の山 2）。
 * - 中身は vm/bake.sh（利用者に関係なく同じもの）。作るたびに S3 の vm/ から取るので、bake.sh を変えてもここは変えない。
 * - できた AMI の ID を SSM の VM_AMI_PARAM に書く。起動テンプレートは起動のたびにこれを読むので、CDK のデプロイは要らない。
 * - 週 1 回、親の Amazon Linux 2023 が新しくなったときだけ作る。ソフトの版を上げたら、手でパイプラインを動かす。
 * - 古い AMI とスナップショットは、ライフサイクルのポリシーが消す（新しい 3 世代を残す）。
 */
export class ImageStack extends Stack {
  constructor(scope: Construct, id: string, props: ImageStackProps) {
    super(scope, id, props);
    const { cfg, network } = props;
    const bucket = network.artifactBucket.bucketName;
    const name = `${cfg.prefix}-vm`;
    // レシピとコンポーネントは版を変えないと作り直せない。中身を変えたら、ここを上げる
    const version = '1.0.0';

    const component = new imagebuilder.CfnComponent(this, 'Bake', {
      name: `${name}-bake`,
      version,
      platform: 'Linux',
      description: 'Install the packages and tools of a gekko18 VM (vm/bake.sh)',
      data: JSON.stringify({
        name: `${name}-bake`,
        schemaVersion: 1.0,
        phases: [{
          name: 'build',
          steps: [{
            name: 'Bake',
            action: 'ExecuteBash',
            inputs: {
              commands: [
                'set -euxo pipefail',
                'install -d -m 700 /opt/gekko',
                `aws s3 cp --recursive --region ${this.region} s3://${bucket}/vm/ /opt/gekko/vm/`,
                `GEKKO_REGION=${this.region} GEKKO_BUCKET=${bucket} bash /opt/gekko/vm/bake.sh`,
                // VM のファイルは起動のたびに S3 から取り直すので、AMI には残さない
                'rm -rf /opt/gekko/vm',
              ],
            },
          }],
        }],
      }),
    });

    const recipe = new imagebuilder.CfnImageRecipe(this, 'Recipe', {
      name,
      version,
      // AWS 管理の Amazon Linux 2023 の最新
      parentImage: `arn:aws:imagebuilder:${this.region}:aws:image/amazon-linux-2023-x86/x.x.x`,
      components: [{ componentArn: component.attrArn }],
      blockDeviceMappings: [{
        deviceName: '/dev/xvda',
        ebs: { volumeSize: 30, volumeType: 'gp3', encrypted: true, deleteOnTermination: true },
      }],
    });

    // 作業用のインスタンスのロール。ソフト置き場を読むだけ
    const role = new iam.Role(this, 'BuildRole', {
      assumedBy: new iam.ServicePrincipal('ec2.amazonaws.com'),
      managedPolicies: [
        iam.ManagedPolicy.fromAwsManagedPolicyName('EC2InstanceProfileForImageBuilder'),
        iam.ManagedPolicy.fromAwsManagedPolicyName('AmazonSSMManagedInstanceCore'),
      ],
    });
    network.artifactBucket.grantRead(role);
    const profile = new iam.CfnInstanceProfile(this, 'BuildProfile', { roles: [role.roleName] });

    // サブネットを指定しないので、デフォルト VPC（公開 IP あり）で作る。PoC の VPC には NAT も
    // インターフェイス型のエンドポイントもなく、作業用のインスタンスが SSM に届かないため
    const infra = new imagebuilder.CfnInfrastructureConfiguration(this, 'Infra', {
      name,
      instanceProfileName: profile.ref,
      instanceTypes: ['t3a.large'],
      terminateInstanceOnFailure: true,
      instanceMetadataOptions: { httpTokens: 'required', httpPutResponseHopLimit: 1 },
    });

    const distribution = new imagebuilder.CfnDistributionConfiguration(this, 'Distribution', {
      name,
      distributions: [{
        region: this.region,
        amiDistributionConfiguration: { Name: `${name}-{{ imagebuilder:buildDate }}` },
        ssmParameterConfigurations: [{ parameterName: VM_AMI_PARAM, dataType: 'aws:ec2:image' }],
      }],
    });

    const pipeline = new imagebuilder.CfnImagePipeline(this, 'Pipeline', {
      name,
      imageRecipeArn: recipe.attrArn,
      infrastructureConfigurationArn: infra.attrArn,
      distributionConfigurationArn: distribution.attrArn,
      schedule: {
        scheduleExpression: 'cron(0 18 ? * SUN *)', // 日本時間の月曜 3 時
        pipelineExecutionStartCondition: 'EXPRESSION_MATCH_AND_DEPENDENCY_UPDATES_AVAILABLE',
      },
      imageTestsConfiguration: { imageTestsEnabled: false },
      imageScanningConfiguration: { imageScanningEnabled: false },
      enhancedImageMetadataEnabled: false,
    });

    const lifecycleRole = new iam.Role(this, 'LifecycleRole', {
      assumedBy: new iam.ServicePrincipal('imagebuilder.amazonaws.com'),
      managedPolicies: [iam.ManagedPolicy.fromAwsManagedPolicyName('service-role/EC2ImageBuilderLifecycleExecutionPolicy')],
    });
    const lifecycle = new imagebuilder.CfnLifecyclePolicy(this, 'Lifecycle', {
      name,
      executionRole: lifecycleRole.roleArn,
      resourceType: 'AMI_IMAGE',
      policyDetails: [{
        action: { type: 'DELETE', includeResources: { amis: true, snapshots: true } },
        filter: { type: 'COUNT', value: 3 },
      }],
      resourceSelection: { recipes: [{ name, semanticVersion: version }] },
    });
    lifecycle.addResourceDependency(recipe);

    new CfnOutput(this, 'PipelineArn', { value: pipeline.attrArn });
    new CfnOutput(this, 'VmAmiParameter', { value: VM_AMI_PARAM });

    acknowledge(this, [
      { id: 'AwsSolutions-IAM4', reason: 'Image Builder の作業用インスタンスとライフサイクルには、AWS 管理のポリシーを使う' },
      { id: 'AwsSolutions-IAM5', reason: 'ソフト置き場の読み取り（grantRead が作るオブジェクトのワイルドカード）' },
    ]);
  }
}
