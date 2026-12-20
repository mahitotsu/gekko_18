// claude.ai を入口にする PoC。公開の MCP と、EC2 の権限を持つ起動の Lambda を分ける。
import { Annotations, App, CfnOutput, CfnResource, Duration, RemovalPolicy, Stack, Tags } from "aws-cdk-lib";
import * as cognito from "aws-cdk-lib/aws-cognito";
import * as ec2 from "aws-cdk-lib/aws-ec2";
import * as iam from "aws-cdk-lib/aws-iam";
import { Architecture, CfnWebFunctionEndpoint, Code, Function as Lambda, Runtime, WebFunction, WebFunctionAuthType, WebFunctionCode, WebFunctionRuntime } from "aws-cdk-lib/aws-lambda";
import { LogGroup, RetentionDays } from "aws-cdk-lib/aws-logs";

const PROJECT = "gekko18-entry";
const CLAUDE_CLIENT = "https://claude.ai/oauth/mcp-oauth-client-metadata";
const CLAUDE_CALLBACK = "https://claude.ai/api/mcp/auth_callback";
const LIFETIME_MINUTES = 60;
const removalPolicy = RemovalPolicy.DESTROY;

const app = new App();
const stack = new Stack(app, "Gekko18Entry", {
  env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: "ap-northeast-1" },
  description: "PoC: claude.ai as the entry point of gekko_18. Remove with cdk destroy.",
});
Tags.of(stack).add("project", PROJECT);

// ---------------- 利用者の識別: Cognito ----------------
const pool = new cognito.UserPool(stack, "Pool", {
  userPoolName: `${PROJECT}-users`, featurePlan: cognito.FeaturePlan.ESSENTIALS, // CIMD に要る
  selfSignUpEnabled: false, signInAliases: { username: true }, mfa: cognito.Mfa.OFF, removalPolicy,
});
const domain = pool.addDomain("Domain", {
  cognitoDomain: { domainPrefix: `${PROJECT}-${stack.account}` },
  managedLoginVersion: cognito.ManagedLoginVersion.NEWER_MANAGED_LOGIN,
});
// ---------------- VM: 通信もロールもない最小の EC2。時間がたつと自分で終了する ----------------
const vpc = ec2.Vpc.fromLookup(stack, "Vpc", { isDefault: true });
const sg = new ec2.SecurityGroup(stack, "VmSg", { vpc, allowAllOutbound: false, description: "Entry PoC VM. No inbound, no outbound." });
const userData = ec2.UserData.forLinux();
userData.addCommands(`shutdown -h +${LIFETIME_MINUTES}`);
const template = new ec2.LaunchTemplate(stack, "VmTemplate", {
  instanceType: new ec2.InstanceType("t4g.nano"),
  machineImage: ec2.MachineImage.latestAmazonLinux2023({ cpuType: ec2.AmazonLinuxCpuType.ARM_64 }),
  securityGroup: sg, userData, requireImdsv2: true,
  instanceInitiatedShutdownBehavior: ec2.InstanceInitiatedShutdownBehavior.TERMINATE,
});

// ---------------- 起動の Lambda: EC2 の権限はここだけ ----------------
const launch = new Lambda(stack, "Launch", {
  runtime: Runtime.PYTHON_3_13, architecture: Architecture.ARM_64, handler: "index.handler",
  code: Code.fromAsset("lambda/launch"), timeout: Duration.seconds(30), memorySize: 256,
  environment: {
    PROJECT_TAG: PROJECT, LIFETIME_MINUTES: String(LIFETIME_MINUTES),
    TEMPLATE_ID: template.launchTemplateId!, TEMPLATE_VERSION: template.latestVersionNumber,
  },
  logGroup: new LogGroup(stack, "LaunchLogs", { retention: RetentionDays.ONE_WEEK, removalPolicy }),
});
const arn = (resource: string, account = stack.account) => `arn:aws:ec2:${stack.region}:${account}:${resource}`;
launch.addToRolePolicy(new iam.PolicyStatement({ actions: ["ec2:DescribeInstances"], resources: ["*"] }));
// 起動は、この起動テンプレートからだけ。タグのない VM は作れない
launch.addToRolePolicy(new iam.PolicyStatement({
  actions: ["ec2:RunInstances"], resources: [arn("instance/*")],
  conditions: {
    ArnEquals: { "ec2:LaunchTemplate": arn(`launch-template/${template.launchTemplateId}`) },
    StringEquals: { "aws:RequestTag/project": PROJECT, "ec2:InstanceType": "t4g.nano" },
  },
}));
launch.addToRolePolicy(new iam.PolicyStatement({
  actions: ["ec2:RunInstances"],
  resources: [arn("volume/*"), arn("network-interface/*"), arn("subnet/*"), arn(`security-group/${sg.securityGroupId}`),
    arn(`launch-template/${template.launchTemplateId}`), arn("image/*", "")],
}));
launch.addToRolePolicy(new iam.PolicyStatement({
  actions: ["ec2:CreateTags"], resources: [arn("instance/*"), arn("volume/*"), arn("network-interface/*")],
  conditions: { StringEquals: { "ec2:CreateAction": "RunInstances" } },
}));
launch.addToRolePolicy(new iam.PolicyStatement({
  actions: ["ec2:TerminateInstances"], resources: [arn("instance/*")],
  conditions: { StringEquals: { "aws:ResourceTag/project": PROJECT } },
}));

// ---------------- 公開の MCP ----------------
const NAME = `${PROJECT}-mcp`;
const web = new WebFunction(stack, "Web", {
  webFunctionName: NAME, code: WebFunctionCode.fromAssetToManagedBucket("build/lambda"), runtime: WebFunctionRuntime.NODEJS_24_X,
  environment: { USER_POOL_ID: pool.userPoolId, LAUNCH_FUNCTION: launch.functionName },
  logGroup: new LogGroup(stack, "WebLogs", { retention: RetentionDays.ONE_WEEK, removalPolicy }),
  timeout: Duration.seconds(60),
  defaultEndpointAuth: WebFunctionAuthType.APPLICATION_MANAGED, // アプリが Cognito のトークンを検証する
  defaultEndpoint: { maxEnvironments: 10, rateLimit: 100 },
});
Annotations.of(web.endpoint).acknowledgeWarning("@aws-cdk/aws-lambda:webFunctionPublicEndpoint", "アプリが Cognito のトークンを検証する");
// 部品は関数名の欄に ARN を入れるが、公開と巻き戻しの失敗につながるので、名前に直す（gekko_19 と同じ）
const endpoint = web.endpoint.node.defaultChild as CfnWebFunctionEndpoint;
for (const r of [web.resourceRevision, endpoint]) {
  r.addPropertyOverride("FunctionName", NAME);
  r.addResourceDependency(web.resource);
}
launch.grantInvoke(web);

// ---------------- claude.ai に許す scope と CIMD ----------------
const manage = new cognito.ResourceServerScope({ scopeName: "manage", scopeDescription: "Manage your own development environment" });
// 名前は MCP の URL にする。claude.ai が付ける resource と違うと、Cognito は invalid_target で拒否する
const connectorUrl = `https://${web.endpoint.domainName}/mcp`;
const env = pool.addResourceServer("McpRs", { userPoolResourceServerName: "gekko18-entry-mcp", identifier: connectorUrl, scopes: [manage] });
// CIMD のクライアントは、このアプリクライアントに許した scope だけを得る
const client = pool.addClient("Claude", {
  userPoolClientName: "claude-connector", generateSecret: false, authFlows: {},
  oAuth: {
    flows: { authorizationCodeGrant: true },
    scopes: [cognito.OAuthScope.resourceServer(env, manage)], callbackUrls: [CLAUDE_CALLBACK],
  },
  accessTokenValidity: Duration.minutes(60), refreshTokenValidity: Duration.days(1),
});
new cognito.CfnManagedLoginBranding(stack, "Branding", {
  userPoolId: pool.userPoolId, clientId: client.userPoolClientId, useCognitoProvidedValues: true,
});
new CfnResource(stack, "Cimd", {
  type: "AWS::Cognito::CIMDPolicy",
  properties: { UserPoolId: pool.userPoolId, ClientId: client.userPoolClientId, PolicyName: "claude-ai", URLPatterns: [CLAUDE_CLIENT] },
});

new CfnOutput(stack, "ConnectorUrl", { value: connectorUrl });
new CfnOutput(stack, "UserPoolId", { value: pool.userPoolId });
new CfnOutput(stack, "ClientId", { value: client.userPoolClientId });
new CfnOutput(stack, "LoginDomain", { value: domain.baseUrl() });
new CfnOutput(stack, "LaunchFunction", { value: launch.functionName });
