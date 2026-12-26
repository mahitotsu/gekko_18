import { PocConfig } from './config.js';

/**
 * VM の出口の許可リスト。ここだけに書き、Squid（proxy/squid.conf）と DNS Firewall（Network スタック）の両方の設定を作る。
 * `*.example.com` はサブドメインだけ、`example.com` はその名前だけを表す。
 */
export interface EgressLists {
  /**
   * AI と開発者が、Squid の 3128 番を通って行ける先。TLS を解き、GET と HEAD だけを通す。
   * 足すときは、GET だけでも持ち出しに使えないか（誰でも自分の置き場所を作れて、受けた要求を見られる宛先でないか）を確かめる。
   * GitHub と nodejs.org はここに書かない。パスまで絞る規則が、proxy/squid.conf にある。GitHub の API は Gateway の MCP を使う。
   */
  readonly read: string[];
  /** VM の管理用のプログラムが、Squid の 3130 番を通って行ける先。TLS は解かない。自分の Gateway の 2 つは、proxy/start.sh が起動時に足す。 */
  readonly admin: string[];
  /** 名前を挙げて止める先。許可リストを広げても、止まったままにする。 */
  readonly blocked: string[];
  /** 名前だけを引ける先。VM からは、Squid を通っても行けない（proxy/squid.conf にパスの規則がある GitHub などを除く）。 */
  readonly dnsOnly: string[];
}

export function egressLists(cfg: PocConfig, region: string, account: string): EgressLists {
  const aws = (service: string) => `${service}.${region}.amazonaws.com`;
  return {
    read: [
      'registry.npmjs.org', 'pypi.org', 'files.pythonhosted.org', // パッケージ
      'docker.io', '*.docker.io', '*.docker.com', // rootless Docker のイメージ（4-10）
      // ランタイムを入れる mise（段階 4）。版の一覧と、配布物の署名を確かめるためのデータ。どれも、置けるのは運営元だけ。
      // 配布物そのもの（nodejs.org と GitHub）は、proxy/squid.conf がパスまで絞る
      'mise-versions.jdx.dev', 'tuf-repo.github.com', 'tuf-repo-cdn.sigstore.dev',
    ],
    admin: [
      // 起動処理の設定の読み取り、管理者の SSM の接続、利用の可視化（C48）。全アカウントに共用のホストなので、AI には使わせない。
      // *.amazonaws.com は使わない。他人の S3 バケットや Gateway にも届くため
      aws('ssm'), aws('ssmmessages'), aws('ec2messages'), aws('monitoring'),
      `${cfg.prefix}-${account}.auth.${region}.amazoncognito.com`, // サインインとトークンの取り直し
    ],
    // GitHub Copilot。Gateway を通らない AI は統制できない。GitHub の MCP サーバー（api.githubcopilot.com）は、
    // Gateway が AWS の側から呼ぶので、ここでは要らない
    blocked: ['githubcopilot.com', '*.githubcopilot.com', 'copilot-proxy.githubusercontent.com', 'copilot-telemetry.githubusercontent.com'],
    dnsOnly: [
      '*.compute.internal',
      `*.${cfg.vmZone}`, // VM と proxy の名前
      `*.gateway.bedrock-agentcore.${region}.amazonaws.com`, // Squid が引く。行ける先は、自分の 2 つだけに Squid が絞る
      // S3 はエンドポイントを通る。行ける先は、エンドポイントのポリシーが絞る
      aws('s3'), `*.s3.${region}.amazonaws.com`, `al2023-repos-${region}-de612dc2.s3.dualstack.${region}.amazonaws.com`,
      `*.efs.${region}.amazonaws.com`,
      aws('acm'), aws('logs'), // proxy の EC2 が使う（証明書の書き出しと、Squid の記録）
      'nodejs.org', 'release-assets.githubusercontent.com', // Squid がパスを絞って通す（ランタイムの配布元）
      'github.com', 'api.github.com', // Squid が git の通信だけを通す。API は、proxy の EC2 がトークンの取り直しに使う
    ],
  };
}

/** Squid の書き方にする。`.example.com` は、その名前とサブドメインの両方に当たる。片方を重ねて書くと、Squid が警告を出す。 */
export function squidDomains(domains: string[]): string {
  const wide = domains.filter((d) => d.startsWith('*.')).map((d) => d.slice(1));
  return [...wide, ...domains.filter((d) => !d.startsWith('*.') && !wide.some((w) => `.${d}`.endsWith(w)))].join('\n') + '\n';
}
