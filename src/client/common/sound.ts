/**
 * カウントダウンの効果音。司会用画面とスクリーンで共用する。
 *
 * 音源は公開できないので、司会用画面を開いたときに保存したキーでサーバーから読む。
 * ブラウザは操作があるまで音を出させないため、`enable`はボタンを押した中で呼ぶ。
 */
import { SOUND_ZERO_HEADER } from "../../shared/protocol.js";
import { nextDeadline, playback, soundAction, type Cue } from "./sound-model.js";

export type EnableResult = "ok" | "denied" | "missing" | "failed";

export const ENABLE_ERRORS: Record<Exclude<EnableResult, "ok">, string> = {
  denied: "音を出せません。司会用画面をアクセスキーで開き直してください",
  missing: "効果音がまだ登録されていません。大会の一覧から登録してください",
  failed: "効果音を読み込めませんでした。もう一度押してください",
};

export function createCountdownSound() {
  let context: AudioContext | null = null;
  let buffer: AudioBuffer | null = null;
  let zeroMs = 0;
  let source: AudioBufferSourceNode | null = null;
  /** 最後に届いた出題の、制限時間が0になる時刻（`performance.now()`の時刻） */
  let target: { round: number; deadline: number } | null = null;
  /** 鳴らし始めたときに合わせた相手 */
  let playing: { round: number; deadline: number } | null = null;
  /** 読み込み中に止められた・大会を替えたときに、古い読み込みを捨てる */
  let generation = 0;

  function stop() {
    source?.stop();
    source?.disconnect();
    source = null;
    playing = null;
  }

  function sync() {
    if (!context || !buffer) return;
    if (!target) return stop();
    const now = performance.now();
    const action = soundAction(playing, { round: target.round, remainingMs: target.deadline - now }, now);
    if (action === "keep") return;
    stop();
    if (action === "stop") return;
    const latencyMs = (context.outputLatency || context.baseLatency || 0) * 1000;
    const at = playback(target.deadline - performance.now(), zeroMs, buffer.duration * 1000, latencyMs);
    if (!at) return;
    source = context.createBufferSource();
    source.buffer = buffer;
    source.connect(context.destination);
    source.start(context.currentTime + at.delay, at.offset);
    playing = { ...target };
  }

  function disable() {
    generation++;
    stop();
    void context?.close();
    context = null;
    buffer = null;
  }

  return {
    get enabled() {
      return buffer !== null;
    },

    /** 状態が届くたびに呼ぶ。鳴らす出題でなくなったら止める */
    update(cue: Cue | null) {
      // 鳴らしていない間も数字と同じ時刻を持つ（途中で「音を出す」を押しても揃う）
      const previous = cue && target?.round === cue.round ? target.deadline : null;
      target = cue && { round: cue.round, deadline: nextDeadline(previous, cue.remainingMs, performance.now()) };
      sync();
    },

    async enable(eventId: string, key: string | null): Promise<EnableResult> {
      disable();
      if (!key) return "denied";
      const mine = generation;
      // awaitより前に作る。後では、ボタンの操作として扱われず音が出ないブラウザがある
      const created = new AudioContext();
      context = created;
      void created.resume();
      let result: EnableResult = "failed";
      try {
        const response = await fetch(`/api/events/${eventId}/sound`, {
          headers: { Authorization: `Bearer ${key}` },
          cache: "no-store",
        });
        if (response.status === 401) result = "denied";
        else if (response.status === 404) result = "missing";
        else if (response.ok) {
          const decoded = await created.decodeAudioData(await response.arrayBuffer());
          if (mine !== generation) return "failed";
          zeroMs = Number(response.headers.get(SOUND_ZERO_HEADER));
          buffer = decoded;
          sync();
          return "ok";
        }
      } catch {
        // 通信か、音声として読めなかった
      }
      if (mine === generation) disable();
      return result;
    },

    disable,
  };
}
