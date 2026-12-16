/** カウントダウンの効果音の、鳴らす条件と位置。画面の部品（`sound.ts`）から分けてある */
import { SOUND_SECONDS } from "../../shared/config.js";
import type { EventState } from "../../shared/protocol.js";

/** 音を合わせる相手。効果音を鳴らす出題中だけある */
export interface Cue {
  round: number;
  remainingMs: number;
}

/** 効果音を鳴らす出題か。10秒の問題（同点決勝を含む）の出題中だけ */
export function cueOf(state: Pick<EventState, "phase" | "question" | "tiebreak">): Cue | null {
  if (state.phase !== "question") return null;
  const asking = state.question ?? state.tiebreak;
  if (!asking || asking.seconds !== SOUND_SECONDS) return null;
  return { round: asking.round, remainingMs: asking.remainingMs };
}

/**
 * 今から鳴らす位置。`delay`秒待ってから、音の頭から`offset`秒の所を鳴らす。
 * 残りが0になる瞬間に`zeroMs`の位置が聞こえるように、出力の遅れの分だけ先を鳴らす。
 * 鳴らす部分が残っていなければ`null`
 */
export function playback(remainingMs: number, zeroMs: number, durationMs: number, latencyMs = 0) {
  const position = zeroMs - remainingMs + latencyMs;
  if (position >= durationMs) return null;
  return { delay: Math.max(0, -position) / 1000, offset: Math.max(0, position) / 1000 };
}

/** 届いた「残り」との差がこれを超えたら鳴らし直す。下回る分は通信の揺れとして追わない */
export const RESYNC_MS = 150;

/**
 * 届いた「残り」が、今の相手（`deadline`）のままでよい範囲か。
 * 効果音とスクリーンの数字が同じ基準で合わせ直すように、両方から使う
 */
export function holdsDeadline(deadline: number, remainingMs: number, now: number): boolean {
  return Math.abs(deadline - (now + remainingMs)) <= RESYNC_MS;
}

/**
 * 届いた「残り」を受けた後の、制限時間が0になる時刻。同じ出題の`previous`が無ければ`null`を渡す。
 * 残り0（締め切り）は揺れとして扱わず、すぐ0にする
 */
export function nextDeadline(previous: number | null, remainingMs: number, now: number): number {
  if (previous !== null && remainingMs > 0 && holdsDeadline(previous, remainingMs, now)) return previous;
  return now + remainingMs;
}

interface Target {
  round: number;
  /** 制限時間が0になる時刻 */
  deadline: number;
}

/**
 * 状態が届いたときに、鳴っている音をどうするか。
 * 猶予時間のあいだは残り0のまま状態が何度も届くので、始めも合わせ直しもしない
 */
export function soundAction(
  playing: Target | null,
  cue: Cue | null,
  now: number,
): "stop" | "keep" | "start" {
  if (!cue) return "stop";
  const same = playing?.round === cue.round;
  if (cue.remainingMs <= 0) return same ? "keep" : "stop";
  if (same && holdsDeadline(playing.deadline, cue.remainingMs, now)) return "keep";
  return "start";
}
