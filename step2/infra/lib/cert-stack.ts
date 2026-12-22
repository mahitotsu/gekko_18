import { Stack, StackProps } from 'aws-cdk-lib';
import * as acm from 'aws-cdk-lib/aws-certificatemanager';
import * as route53 from 'aws-cdk-lib/aws-route53';
import { Construct } from 'constructs';
import { PocConfig } from './config.js';

export interface CertStackProps extends StackProps {
  readonly cfg: PocConfig;
}

/**
 * 入口の CloudFront に付ける証明書（*.<domain>）。CloudFront の証明書は us-east-1 に置く必要があるので、
 * このスタックだけ us-east-1 にデプロイする。検証は、公開ホストゾーンへの DNS レコードで自動に行う（設計書 4-2）。
 */
export class CertStack extends Stack {
  readonly certificate: acm.Certificate;
  /** ランディングページ（<domain> そのもの）の証明書。ワイルドカードは <domain> を覆わない。 */
  readonly landingCertificate: acm.Certificate;

  constructor(scope: Construct, id: string, props: CertStackProps) {
    super(scope, id, props);
    const { cfg } = props;
    const zone = route53.HostedZone.fromLookup(this, 'Zone', { domainName: cfg.hostedZone });
    // ワイルドカードは 1 階層だけを覆う。開発者ごとの <利用者>.<domain> はすべてこれで覆える
    this.certificate = new acm.Certificate(this, 'Wildcard', {
      domainName: `*.${cfg.domain}`,
      validation: acm.CertificateValidation.fromDns(zone),
    });
    // 今の証明書に名前を足すと置き換えになり、使用中の古い証明書を消せずに詰まるので、別の証明書にする
    this.landingCertificate = new acm.Certificate(this, 'Landing', {
      domainName: cfg.domain,
      validation: acm.CertificateValidation.fromDns(zone),
    });
  }
}
