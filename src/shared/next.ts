/**
 * 番号を指定しないときに次に出す問題。最後に足切りした問題より後で、まだ出していない一番小さい番号
 * （順番を飛ばして出しても飛ばした問題が残り、足切りで出せなくなった問題は指さない）。残りが無ければ`null`。
 * サーバーの出題・操作説明・司会画面で同じ番号になるよう、ここだけで決める
 */
export function nextQuestionNumber(
  total: number,
  asked: readonly number[],
  /** 最後の足切りが区切った問題。足切りしていなければ0 */
  cutAfter: number,
): number | null {
  for (let number = cutAfter + 1; number <= total; number++) {
    if (!asked.includes(number)) return number;
  }
  return null;
}
