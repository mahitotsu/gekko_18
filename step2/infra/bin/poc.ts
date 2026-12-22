#!/usr/bin/env node
// PoC 環境のアプリ。スタックの順番は Network → Cert（us-east-1）→ Front、Identity → Tools → Gateway → DevEnv（利用者ごと）。
// 値は cdk.json の context（gekko:*）で変える。`-c gekko:xxx=...` で上書きできる。
import { App, Tags, Validations } from 'aws-cdk-lib';
import { AwsSolutionsChecks } from 'cdk-nag';
import { NetworkStack } from '../lib/network-stack.js';
import { IdentityStack } from '../lib/identity-stack.js';
import { ToolsStack } from '../lib/tools-stack.js';
import { GatewayStack } from '../lib/gateway-stack.js';
import { DevEnvStack } from '../lib/devenv-stack.js';
import { CertStack } from '../lib/cert-stack.js';
import { FrontStack } from '../lib/front-stack.js';
import { ProbeStack } from '../lib/probe-stack.js';
import { ImageStack } from '../lib/image-stack.js';
import { readConfig } from '../lib/config.js';

const app = new App();
const cfg = readConfig(app);
const env = { account: process.env.CDK_DEFAULT_ACCOUNT, region: 'ap-northeast-1' };

const network = new NetworkStack(app, 'Gekko18Network', { env, cfg });
// VM の AMI（Image Builder）。起動テンプレートは、できた AMI の ID を SSM から起動のたびに読む
new ImageStack(app, 'Gekko18Image', { env, cfg, network });
// 入口の CloudFront の証明書は us-east-1 に置く
const cert = new CertStack(app, 'Gekko18Cert', {
  env: { account: env.account, region: 'us-east-1' }, cfg, crossRegionReferences: true,
});
new FrontStack(app, 'Gekko18Front', { env, cfg, network, certificate: cert.certificate,
  landingCertificate: cert.landingCertificate, crossRegionReferences: true });
// 中継の試し（中継の ASG に、CloudFront から HTTPS と WebSocket で届くか）の裏側。-c gekko:probe=true で作る
if (cfg.probe) new ProbeStack(app, 'Gekko18Probe', { env, cfg, network });
const identity = new IdentityStack(app, 'Gekko18Identity', { env, cfg });
const tools = new ToolsStack(app, 'Gekko18Tools', { env, cfg, identity });
const gateway = new GatewayStack(app, 'Gekko18Gateway', { env, cfg, identity, tools });

for (const user of cfg.users) {
  const dev = new DevEnvStack(app, `Gekko18Dev-${user}`, { env, cfg, user, network, identity });
  dev.addStackDependency(gateway, 'VM は起動時に Gateway の URL を SSM から読む');
}

Tags.of(app).add('project', 'gekko18-poc');
if (app.node.tryGetContext('gekko:nag') !== 'false') {
  Validations.of(app).addPlugins(new AwsSolutionsChecks(app));
}
