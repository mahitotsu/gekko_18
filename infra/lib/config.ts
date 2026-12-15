import { App } from 'aws-cdk-lib';

/** cdk.json の context（gekko:*）から読む PoC の設定。 */
export interface PocConfig {
  /** Cognito のユーザー名。VM の所有者の照合にも使う。 */
  readonly users: string[];
  /** web クライアントのアクセストークンの有効期間（分）。C17 では 5 にする。 */
  readonly accessTokenMinutes: number;
  /** 推論用 Gateway の inference コネクター（bedrock-runtime など）。 */
  readonly inferenceConnector: string;
  readonly primaryModel: string;
  readonly fallbackModel: string;
  /** OBO の actor token の中身（M2M か NONE）。 */
  readonly oboActorToken: string;
  /** OBO で求める aud。Cognito のリソースサーバーの識別子。 */
  readonly oboAudience: string;
  /** C26 用。この sub の推論を 0 件に絞る。空なら絞らない。 */
  readonly blockedSub: string;
  /** GitHub の OAuth アプリの Secrets Manager の名前。空なら 3LO を作らない。 */
  readonly githubSecretName: string;
  readonly githubTools: string[];
  /** VM のインスタンスタイプ。 */
  readonly instanceType: string;
  /** VM をスポット（1 回限り、回収されたら終了）で起動するか。 */
  readonly spot: boolean;
  /** すべての名前の接頭辞。 */
  readonly prefix: string;
  /** SSM パラメーターの接頭辞。 */
  readonly paramPrefix: string;
}

export function readConfig(app: App): PocConfig {
  const get = (k: string, d = ''): string => String(app.node.tryGetContext(`gekko:${k}`) ?? d);
  const list = (s: string) => s.split(',').map((x) => x.trim()).filter(Boolean);
  return {
    users: list(get('users', 'dev-a,dev-b')),
    accessTokenMinutes: Number(get('accessTokenMinutes', '60')),
    inferenceConnector: get('inferenceConnector', 'bedrock-runtime'),
    primaryModel: get('primaryModel'),
    fallbackModel: get('fallbackModel'),
    oboActorToken: get('oboActorToken', 'M2M'),
    oboAudience: get('oboAudience', 'whoami'),
    blockedSub: get('blockedSub'),
    githubSecretName: get('githubSecretName'),
    githubTools: list(get('githubTools', 'get_me')),
    instanceType: get('instanceType', 't3a.small'),
    spot: get('spot', 'true') !== 'false',
    prefix: 'gekko18',
    paramPrefix: '/gekko18',
  };
}
