/**
 * 回答時間（サーバーの出題時刻から、参加者がボタンを押した瞬間まで）を求める。
 *
 * 問題はスクリーンで全員が同時に見るので、基準は全員共通のサーバーの出題時刻にする
 * （スマホに問題が届いてから数えると、下りの遅い人ほどスクリーンで先に問題を読めて有利になる）。
 * 押してから送るまで（切断中の待ちと送り直しを含む）は端末が測った`heldMs`を、
 * 上りの遅れは端末が測った往復時間の半分を、受け付けた時刻から引く。
 * 端末の時計の時刻は使わない（経過時間だけを使う）。
 */
import { MAX_RTT_MS, type AnswerTiming } from "../shared/protocol";

export function answerTime(startedAt: number, receivedAt: number, timing: AnswerTiming): number {
  const sinceStart = Math.max(0, receivedAt - startedAt);
  const held = timing.heldMs ?? 0;
  // 往復時間は大きすぎる値を切り詰める（回答時間を縮めるための値を通しにくくする）
  const uplink = Math.min(timing.rttMs ?? 0, MAX_RTT_MS) / 2;
  // 出題より前に押したことにはならない。また受け付けた時刻より後にもならない
  return Math.round(Math.min(sinceStart, Math.max(0, sinceStart - held - uplink)));
}
