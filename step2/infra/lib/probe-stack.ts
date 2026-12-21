import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import { CfnOutput, Stack, StackProps } from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import { acknowledge } from './nag.js';
import { Construct } from 'constructs';
import { PocConfig } from './config.js';
import { NetworkStack } from './network-stack.js';

export interface ProbeStackProps extends StackProps {
  readonly cfg: PocConfig;
  readonly network: NetworkStack;
}

/**
 * 段階 2 の最初の試しの裏側。VM の代わりに、HTTP と WebSocket のエコーを返す。
 * VM と同じタグ（Owner）で、登録の Lambda が Cloud Map に probe.<namespace> として載せる。
 * 中継からの 80 だけを受け、外へは出ない（ソフトは AL2023 の python3 だけで足りる）。
 */
export class ProbeStack extends Stack {
  constructor(scope: Construct, id: string, props: ProbeStackProps) {
    super(scope, id, props);
    const { cfg, network } = props;
    const sg = new ec2.SecurityGroup(this, 'Sg', { vpc: network.vpc, allowAllOutbound: false, description: 'Probe backend' });
    sg.addIngressRule(network.relaySg, ec2.Port.tcp(80), 'Relay nginx');
    const echo = readFileSync(path.join(import.meta.dirname, '..', 'probe', 'echo.py'), 'utf8');
    const userData = ec2.UserData.forLinux();
    userData.addCommands(
      'set -euxo pipefail',
      "cat > /usr/local/bin/gekko-echo.py <<'PYEOF'", echo.trimEnd(), 'PYEOF',
      'systemd-run --unit gekko-echo --property Restart=always python3 /usr/local/bin/gekko-echo.py',
    );
    const probe = new ec2.Instance(this, 'Probe', {
      vpc: network.vpc,
      vpcSubnets: { subnetType: ec2.SubnetType.PUBLIC },
      associatePublicIpAddress: false,
      instanceType: new ec2.InstanceType('t4g.nano'),
      machineImage: ec2.MachineImage.latestAmazonLinux2023({ cpuType: ec2.AmazonLinuxCpuType.ARM_64 }),
      securityGroup: sg,
      userData,
      requireImdsv2: true,
      blockDevices: [{ deviceName: '/dev/xvda', volume: ec2.BlockDeviceVolume.ebs(8, { encrypted: true, volumeType: ec2.EbsDeviceVolumeType.GP3 }) }],
    });
    probe.instance.tags.setTag('Name', `${cfg.prefix}-probe`);
    probe.instance.tags.setTag('Owner', 'probe');
    new CfnOutput(this, 'ProbeUrl', { value: `https://probe.${cfg.domain}/` });

    acknowledge(this, [
      { id: 'AwsSolutions-EC28', reason: '試し用の裏側は詳細モニタリングを使わない' },
      { id: 'AwsSolutions-EC29', reason: '試し用の裏側は終了保護を付けない' },
      { id: 'AwsSolutions-IAM4', reason: 'CDK が作るインスタンスのロール' },
    ]);
  }
}
