import { DescribeInstancesCommand, EC2Client, RunInstancesCommand, StartInstancesCommand, TerminateInstancesCommand, type Filter, type Instance } from '@aws-sdk/client-ec2'
import { ChangeResourceRecordSetsCommand, ListResourceRecordSetsCommand, Route53Client } from '@aws-sdk/client-route-53'
import { GetParameterCommand, PutParameterCommand, SSMClient } from '@aws-sdk/client-ssm'
import type { Cloud } from './env.ts'

export interface AwsConfig { project: string, paramPrefix: string, proxyId: string, proxyName: string, zoneId: string }

const ssm = new SSMClient()

/** パラメーターの値。なければ undefined。 */
export async function param(name: string, decrypt = false): Promise<string | undefined> {
  try {
    return (await ssm.send(new GetParameterCommand({ Name: name, WithDecryption: decrypt }))).Parameter?.Value
  }
  catch (e) {
    if ((e as { name?: string }).name === 'ParameterNotFound') return undefined
    throw e
  }
}

/** 鍵を読む。なければ作る（SecureString、AWS 管理の aws/ssm キー）。 */
export async function secretParam(name: string, make: () => string): Promise<string> {
  const found = await param(name, true)
  if (found) return found
  try {
    await ssm.send(new PutParameterCommand({ Name: name, Value: make(), Type: 'SecureString', Overwrite: false }))
  }
  catch (e) {
    // 同時に作った別の実行に任せる
    if ((e as { name?: string }).name !== 'ParameterAlreadyExists') throw e
  }
  return (await param(name, true))!
}

export function awsCloud(cfg: AwsConfig): Cloud {
  const ec2 = new EC2Client()
  const route53 = new Route53Client()
  const describe = async (input: { Filters?: Filter[], InstanceIds?: string[] }): Promise<Instance[]> =>
    ((await ec2.send(new DescribeInstancesCommand(input))).Reservations ?? []).flatMap(r => r.Instances ?? [])
  return {
    // 対象の VM は、いつも Owner タグ（セッションの利用者名）で探す
    async vms(user) {
      const found = await describe({ Filters: [
        { Name: 'tag:project', Values: [cfg.project] },
        { Name: 'tag:Owner', Values: [user] },
        { Name: 'instance-state-name', Values: ['pending', 'running', 'shutting-down'] },
      ] })
      return found.map(i => ({ id: i.InstanceId!, state: i.State!.Name! }))
    },
    async launch(user, runtimes) {
      // 1 人ずつの値は、登録用の Lambda が書く。登録を消した利用者は、サインインが残っていても起動できない
      const [common, own] = await Promise.all([param(`${cfg.paramPrefix}/common`), param(`${cfg.paramPrefix}/users/${user}/config`)])
      if (!common || !own) throw Object.assign(new Error(`${user} は登録されていない`), { name: 'NotRegistered' })
      const p = { ...JSON.parse(common), ...JSON.parse(own) }
      const Tags = [{ Key: 'project', Value: cfg.project }, { Key: 'Owner', Value: user }, { Key: 'Name', Value: `gekko18-${user}` }]
      // VM の起動処理が読む（infra/vm/bootstrap.sh）
      const instanceTags = [...Tags, { Key: 'gekko-runtimes', Value: runtimes ? 'on' : 'off' }]
      const r = await ec2.send(new RunInstancesCommand({
        MinCount: 1,
        MaxCount: 1,
        LaunchTemplate: { LaunchTemplateId: p.template_id, Version: '$Latest' },
        IamInstanceProfile: { Name: p.instance_profile },
        NetworkInterfaces: [{ DeviceIndex: 0, SubnetId: p.subnet_id, PrivateIpAddress: p.private_ip, Groups: [p.sg_id], AssociatePublicIpAddress: false }], // 外へは、proxy の Squid を通って出る
        TagSpecifications: [{ ResourceType: 'instance', Tags: instanceTags }, { ResourceType: 'volume', Tags }],
      }))
      return r.Instances![0]!.InstanceId!
    },
    async terminate(ids) {
      await ec2.send(new TerminateInstancesCommand({ InstanceIds: ids }))
    },
    async proxy() {
      const [i] = await describe({ InstanceIds: [cfg.proxyId] })
      return { state: i!.State!.Name!, ip: i!.PublicIpAddress }
    },
    async startProxy() {
      await ec2.send(new StartInstancesCommand({ InstanceIds: [cfg.proxyId] }))
    },
    async proxyRecord() {
      const r = await route53.send(new ListResourceRecordSetsCommand({
        HostedZoneId: cfg.zoneId, StartRecordName: cfg.proxyName, StartRecordType: 'A', MaxItems: 1,
      }))
      const set = r.ResourceRecordSets?.[0]
      return set?.Name === `${cfg.proxyName}.` && set.Type === 'A' ? set.ResourceRecords?.[0]?.Value : undefined
    },
    async setProxyRecord(ip) {
      await route53.send(new ChangeResourceRecordSetsCommand({
        HostedZoneId: cfg.zoneId,
        ChangeBatch: { Changes: [{ Action: 'UPSERT', ResourceRecordSet: { Name: cfg.proxyName, Type: 'A', TTL: 60, ResourceRecords: [{ Value: ip }] } }] },
      }))
    },
  }
}
