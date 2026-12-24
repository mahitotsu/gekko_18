import { App } from 'aws-cdk-lib';

/** cdk.json の context（gekko:*）から読む PoC の設定。 */
export interface PocConfig {
  /** web クライアントのアクセストークンの有効期間（分）。C6 では 5 にする。 */
  readonly accessTokenMinutes: number;
  /** 推論用 Gateway の inference コネクター（bedrock-runtime など）。 */
  readonly inferenceConnector: string;
  readonly primaryModel: string;
  readonly fallbackModel: string;
  /** Codex のモデル。モデル名に gpt- を含む要求を、すべてこのモデルに送る。空なら Codex 用の経路を作らない。 */
  readonly codexModel: string;
  /** Codex 用のターゲットの inference コネクター。gpt-oss の Responses API は、東京では bedrock-mantle にある。 */
  readonly codexConnector: string;
  /** C10 用。この sub の推論を 0 件に絞る。空なら絞らない。 */
  readonly blockedSub: string;
  /** C7 用。主のモデルの最初のバイトまでの上限（ミリ秒、50 以上）。0 なら上限を設けない。 */
  readonly primaryFirstByteTimeoutMs: number;
  /**
   * GitHub の credential provider の名前。管理者が AgentCore Identity のコンソールで作る。空なら 3LO を作らない。
   * CDK は provider を作らない。作ると、Client secret をテンプレートの動的参照で渡すことになり、デプロイのたびに
   * 自分で置いたシークレットを読む
   */
  readonly githubProvider: string;
  readonly githubTools: string[];
  /** GitHub への書き込みを許すリポジトリ（owner/repo）。MCP のツールは Cedar が（C52）、push は git proxy が照らす。1 つの組織のものだけを並べる。 */
  readonly githubRepos: string[];
  /** AWS MCP Server に SigV4 で署名するときのサービス名（文書で確かめていない。C39 で確かめる）。 */
  readonly awsMcpService: string;
  /** AWS MCP Server のエンドポイントのリージョン。 */
  readonly awsMcpRegion: string;
  /** C42 用。true なら AWS MCP Server の run_script を Cedar で forbid する。 */
  readonly forbidAwsRunScript: boolean;
  /** VM のインスタンスタイプ。 */
  readonly instanceType: string;
  /** VM をスポット（1 回限り、回収されたら終了）で起動するか。 */
  readonly spot: boolean;
  /** VM の AMI。baked は Image Builder が焼いたもの（SSM の /imagebuilder/gekko18/vm-ami）、plain は Amazon Linux 2023 の最新。 */
  readonly vmImage: 'baked' | 'plain';
  /** ブラウザの接続が切れてから code-server が終了し、VM が消えるまでの分（2 以上）。 */
  readonly idleTimeoutMinutes: number;
  /** 入口のドメイン。Web サイトが <domain>、開発者の VM が <利用者>.<domain> になる（設計書 4-2）。 */
  readonly domain: string;
  /** domain を置く Route 53 の公開ホストゾーン。 */
  readonly hostedZone: string;
  /** proxy の EC2 の公開の名前。CloudFront のオリジン。Web function と終了時の Lambda が、今の IP に書き換える。 */
  readonly proxyName: string;
  /** VM の名前を置くプライベートゾーン。proxy の nginx が <利用者>.<vmZone> を引く。 */
  readonly vmZone: string;
  /** VM から見た、出口の Squid の名前。2 段の名前にして、利用者名とぶつからないようにする。 */
  readonly egressName: string;
  /** VM から見た、git proxy の名前。 */
  readonly gitName: string;
  /** すべての名前の接頭辞。 */
  readonly prefix: string;
  /** SSM パラメーターの接頭辞。 */
  readonly paramPrefix: string;
}

export function readConfig(app: App): PocConfig {
  const cfg = read(app);
  // code-server は 60 秒以下の値を受け付けず、起動に失敗する（そのまま VM も終了する）
  if (!(cfg.idleTimeoutMinutes >= 2)) throw new Error('gekko:idleTimeoutMinutes must be 2 or more');
  // nginx の設定とコマンドの引数に入れるので、形を確かめる
  for (const r of cfg.githubRepos) if (!/^[\w-]+\/[\w.-]+$/.test(r)) throw new Error(`gekko:githubRepos must be owner/repo: ${r}`);
  return cfg;
}

function read(app: App): PocConfig {
  const get = (k: string, d = ''): string => String(app.node.tryGetContext(`gekko:${k}`) ?? d);
  const list = (s: string) => s.split(',').map((x) => x.trim()).filter(Boolean);
  return {
    accessTokenMinutes: Number(get('accessTokenMinutes', '60')),
    inferenceConnector: get('inferenceConnector', 'bedrock-runtime'),
    primaryModel: get('primaryModel'),
    fallbackModel: get('fallbackModel'),
    codexModel: get('codexModel'),
    codexConnector: get('codexConnector', 'bedrock-mantle'),
    blockedSub: get('blockedSub'),
    primaryFirstByteTimeoutMs: Number(get('primaryFirstByteTimeoutMs', '0')),
    githubProvider: get('githubProvider'),
    githubTools: list(get('githubTools', 'get_me')),
    githubRepos: list(get('githubRepos')),
    awsMcpService: get('awsMcpService', 'aws-mcp'),
    awsMcpRegion: get('awsMcpRegion', 'ap-northeast-1'),
    forbidAwsRunScript: get('forbidAwsRunScript', 'false') === 'true',
    instanceType: get('instanceType', 't3a.small'),
    spot: get('spot', 'true') !== 'false',
    vmImage: get('vmImage', 'baked') === 'plain' ? 'plain' : 'baked',
    idleTimeoutMinutes: Number(get('idleTimeoutMinutes', '30')),
    domain: get('domain', 'gekko18.mahitotsu.com'),
    hostedZone: get('hostedZone', 'mahitotsu.com'),
    // ワイルドカード *.<domain> の外に置く。中に置くと、レコードがないときに CloudFront 自身を指す
    proxyName: `gekko18-proxy.${get('hostedZone', 'mahitotsu.com')}`,
    vmZone: 'vm.gekko18.internal',
    egressName: 'egress.proxy.vm.gekko18.internal',
    gitName: 'git.proxy.vm.gekko18.internal',
    prefix: 'gekko18',
    paramPrefix: '/gekko18',
  };
}
