/** 効果音の、鳴らす条件と位置。画面の部品（`sound.ts`）から分けてある */
import { SOUND_SECONDS } from "../../shared/config.js";
import type { EventState, SoundKind } from "../../shared/protocol.js";

/** 画面に出す効果音の名前 */
export const SOUND_NAMES: Record<SoundKind, string> = {
  countdown10: "10秒のカウントダウン",
  countdown15: "15秒のカウントダウン",
  countdown20: "20秒のカウントダウン",
  question: "問題を出す時の音",
  counts: "回答人数を出す時の音",
  answer: "正解を出す時の音",
  orderAnswer: "順番選択の正解を出す時の音",
};

/** 種類ごとに読み込む。読めない音があっても、ほかの音は使う（読めなかった種類は`skipped`） */
export async function loadSounds<T>(kinds: readonly SoundKind[], load: (kind: SoundKind) => Promise<T>) {
  const settled = await Promise.allSettled(kinds.map(async (kind) => load(kind)));
  const loaded = new Map<SoundKind, T>();
  const skipped: SoundKind[] = [];
  settled.forEach((result, index) => {
    if (result.status === "fulfilled") loaded.set(kinds[index]!, result.value);
    else skipped.push(kinds[index]!);
  });
  return { loaded, skipped };
}

/** 音を合わせる相手。効果音を鳴らす出題中だけある */
export interface Cue {
  round: number;
  remainingMs: number;
  /** 制限時間。鳴らすカウントダウンの音を選ぶ */
  seconds: number;
}

/** カウントダウンを鳴らす出題か。10・15・20秒の問題（同点決勝を含む）の出題中だけ */
export function cueOf(state: Pick<EventState, "phase" | "question" | "tiebreak">): Cue | null {
  if (state.phase !== "question") return null;
  const asking = state.question ?? state.tiebreak;
  if (!asking || !(SOUND_SECONDS as readonly number[]).includes(asking.seconds)) return null;
  return { round: asking.round, remainingMs: asking.remainingMs, seconds: asking.seconds };
}

/** 出来事の音を決めるのに使う、状態の中の場面 */
export interface Scene {
  phase: EventState["phase"];
  /** 出題中・締め切り・正解発表の出題の通し番号 */
  round: number | null;
  tiebreak: boolean;
  seconds: number | null;
  /** 問題だけを先に出している問題の番号 */
  standby: number | null;
  /** 正解を強調するまでの残り。正解発表でないか、司会の操作待ちなら`null` */
  highlightInMs: number | null;
  /** 順番選択の正解発表で、司会が出した位置の数。順番選択でなければ`null`（古い場面の値には無い） */
  orderShown?: number | null;
}

export function sceneOf(
  state: Pick<EventState, "phase" | "question" | "tiebreak" | "reveal" | "standby">,
): Scene {
  const asking = state.question ?? state.tiebreak;
  const highlightInMs = state.reveal?.highlightInMs ?? state.tiebreak?.result?.highlightInMs ?? null;
  return {
    phase: state.phase,
    round: asking?.round ?? null,
    tiebreak: !state.question && !!state.tiebreak,
    seconds: asking?.seconds ?? null,
    standby: state.standby?.number ?? null,
    highlightInMs: state.phase === "reveal" ? highlightInMs : null,
    orderShown: state.phase === "reveal" ? (state.reveal?.shown ?? null) : null,
  };
}

/** 場面が同じ間は、鳴らした音を止めない */
export const sceneKey = (scene: Scene) => `${scene.phase}:${scene.round}:${scene.standby}`;

export interface Moment {
  kind: "question" | "counts" | "answer" | "orderAnswer";
  delayMs: number;
}

/**
 * 場面の切り替わりで鳴らす音。`previous`は1つ前の場面（開いた直後は`null`）。
 * すでに過ぎた場面（開き直し・「直前の画面に戻る」）では鳴らさない
 */
export function momentsBetween(previous: Scene | null, next: Scene): Moment[] {
  const moments: Moment[] = [];
  const sameRound = previous !== null && previous.round === next.round;
  if (previous && next.standby !== null && previous.standby !== next.standby) {
    moments.push({ kind: "question", delayMs: 0 });
  }
  // 同点決勝は問題だけを先に出さないので、出題で鳴らす
  if (previous && next.tiebreak && next.phase === "question" && !(sameRound && previous.phase === "question")) {
    moments.push({ kind: "question", delayMs: 0 });
  }
  if (next.phase !== "reveal") return moments;
  const revealed = sameRound && previous.phase === "closed";
  if (revealed && !next.tiebreak) moments.push({ kind: "counts", delayMs: 0 });
  const { highlightInMs } = next;
  const answer = (next.orderShown ?? null) === null ? "answer" : "orderAnswer";
  // 順番選択は、司会が位置を1つ出すたびに鳴らす（全部を出したときは下の強調で鳴らす）
  const stepped =
    sameRound &&
    previous.phase === "reveal" &&
    (next.orderShown ?? 0) > (previous.orderShown ?? 0);
  if (highlightInMs === null) {
    if (stepped) moments.push({ kind: answer, delayMs: 0 });
    return moments;
  }
  const pressed = sameRound && previous.phase === "reveal" && previous.highlightInMs === null;
  // 開き直しても、強調がまだ先なら鳴らす
  if (revealed || pressed || (!previous && highlightInMs > 0)) {
    moments.push({ kind: answer, delayMs: highlightInMs });
  }
  return moments;
}

/** 鳴らす音を選ぶ。順番選択の正解の音が無ければ、正解の音で代える */
export function soundFor<T>(loaded: ReadonlyMap<SoundKind, T>, kind: SoundKind): T | undefined {
  return loaded.get(kind) ?? (kind === "orderAnswer" ? loaded.get("answer") : undefined);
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
  cue: Pick<Cue, "round" | "remainingMs"> | null,
  now: number,
): "stop" | "keep" | "start" {
  if (!cue) return "stop";
  const same = playing?.round === cue.round;
  if (cue.remainingMs <= 0) return same ? "keep" : "stop";
  if (same && holdsDeadline(playing.deadline, cue.remainingMs, now)) return "keep";
  return "start";
}
