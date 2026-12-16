import { Validations } from 'aws-cdk-lib';
import { IConstruct } from 'constructs';

/** cdk-nag の指摘を、理由を付けて認める（その construct と配下に効く）。 */
export function acknowledge(scope: IConstruct, items: { id: string; reason: string }[]): void {
  for (const item of items) Validations.of(scope).acknowledge(item);
}
