/**
 * 認証の失敗を記録する回数の上限。間違ったキーの要求を繰り返されても、台帳への書き込み
 * （無料枠）が増え続けないようにする。抑えるのは記録だけで、照合の結果は変えない。
 *
 * メモリで数えるので、超えた分はDurable Objectに触れずに捨てられる。上限はインスタンス
 * （Workerのisolate・大会のDurable Object）ごとで、作り直されると数え直す。
 */
const WINDOW_MS = 60 * 60 * 1000;
export const MAX_DENIED_PER_IP = 10;
/** 多数のIPから来る分も抑える。覚えるIPの数の上限にもなる */
export const MAX_DENIED_TOTAL = 100;

export class DeniedCap {
  private window = 0;
  private total = 0;
  private readonly byIp = new Map<string, number>();

  /** この失敗を記録してよければ`true` */
  allow(ip: string, now = Date.now()): boolean {
    // 記録は1時間ごとの件数なので、同じ区切りで数え直す
    const window = Math.floor(now / WINDOW_MS);
    if (window !== this.window) {
      this.window = window;
      this.total = 0;
      this.byIp.clear();
    }
    const count = this.byIp.get(ip) ?? 0;
    if (count >= MAX_DENIED_PER_IP || this.total >= MAX_DENIED_TOTAL) return false;
    this.byIp.set(ip, count + 1);
    this.total += 1;
    return true;
  }
}
