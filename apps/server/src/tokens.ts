import { createHmac, timingSafeEqual } from 'node:crypto';
import { badRequest } from './errors.js';

/**
 * Opaque consistency tokens (Zanzibar calls them zookies). Signed and bound to a store, so a
 * token from another store or a made-up revision is refused rather than silently misread.
 */
export class Tokens {
  constructor(private readonly secret: string) {}

  issue(storeId: string, revision: number): string {
    return `${revision.toString(36)}.${this.sign(storeId, revision)}`;
  }

  read(storeId: string, token: string): number {
    const [encoded, signature = ''] = token.split('.');
    const revision = Number.parseInt(encoded, 36);
    const expected = Number.isSafeInteger(revision) ? this.sign(storeId, revision) : '';
    const a = Buffer.from(signature);
    const b = Buffer.from(expected);
    if (!b.length || a.length !== b.length || !timingSafeEqual(a, b)) {
      throw badRequest('the consistency token is not valid for this store');
    }
    return revision;
  }

  private sign(storeId: string, revision: number): string {
    return createHmac('sha256', this.secret)
      .update(`${storeId}\n${revision}`)
      .digest('base64url')
      .slice(0, 16);
  }
}
