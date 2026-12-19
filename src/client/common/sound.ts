/**
 * 効果音。司会用画面とスクリーンで共用する。
 *
 * 音源は公開できないので、司会用画面を開いたときに保存したキーでサーバーから読む。
 * ブラウザは操作があるまで音を出させないため、`enable`はボタンを押した中で呼ぶ。
 */
import {
  SOUND_ZERO_HEADER,
  type EventState,
  type SoundKind,
  type SoundListResult,
} from "../../shared/protocol.js";
import { keepAwake } from "./keep-awake.js";
import {
  cueOf,
  loadSounds,
  momentsBetween,
  nextDeadline,
  playback,
  sceneKey,
  sceneOf,
  soundAction,
  soundFor,
  SOUND_NAMES,
  type Moment,
  type Scene,
} from "./sound-model.js";

export type EnableResult = "ok" | "denied" | "missing" | "failed";

export const ENABLE_ERRORS: Record<Exclude<EnableResult, "ok">, string> = {
  denied: "音を出せません。司会用画面をアクセスキーで開き直してください",
  missing: "効果音がまだ登録されていません。大会の一覧から登録してください",
  failed: "効果音を読み込めませんでした。もう一度押してください",
};

/** 一部の音だけ読めなかったときの知らせ */
export const skippedMessage = (skipped: readonly SoundKind[]) =>
  `読めない効果音があります（${skipped.map((kind) => SOUND_NAMES[kind]).join("・")}）。ほかの音は鳴ります`;

interface Loaded {
  buffer: AudioBuffer;
  zeroMs: number;
}

export function createEventSound() {
  let context: AudioContext | null = null;
  let loaded: Map<SoundKind, Loaded> | null = null;
  /** 登録してあるのに読み込めなかった種類 */
  let skipped: SoundKind[] = [];
  let source: AudioBufferSourceNode | null = null;
  /** 最後に届いた出題の、制限時間が0になる時刻（`performance.now()`の時刻） */
  let target: { round: number; deadline: number; seconds: number } | null = null;
  /** 鳴らし始めたときに合わせた相手 */
  let playing: { round: number; deadline: number } | null = null;
  /** 最後に届いた場面。鳴らしていない間も追い、後から「音を出す」を押しても過ぎた音は鳴らさない */
  let scene: Scene | null = null;
  /** 出来事の音のうち、鳴っている・予約してあるもの */
  let shots: AudioBufferSourceNode[] = [];
  /** 読み込み中に止められた・大会を替えたときに、古い読み込みを捨てる */
  let generation = 0;

  function stop() {
    source?.stop();
    source?.disconnect();
    source = null;
    playing = null;
  }

  function stopShots() {
    for (const shot of shots) {
      shot.stop();
      shot.disconnect();
    }
    shots = [];
  }

  function start(buffer: AudioBuffer, delay: number, offset: number) {
    const created = context!.createBufferSource();
    created.buffer = buffer;
    created.connect(context!.destination);
    created.start(context!.currentTime + delay, offset);
    return created;
  }

  function sync() {
    if (!context || !loaded) return;
    if (!target) return stop();
    const now = performance.now();
    const action = soundAction(playing, { round: target.round, remainingMs: target.deadline - now }, now);
    if (action === "keep") return;
    stop();
    if (action === "stop") return;
    const sound = loaded.get(`countdown${target.seconds}` as SoundKind);
    if (!sound) return;
    const latencyMs = (context.outputLatency || context.baseLatency || 0) * 1000;
    const at = playback(target.deadline - performance.now(), sound.zeroMs, sound.buffer.duration * 1000, latencyMs);
    if (!at) return;
    source = start(sound.buffer, at.delay, at.offset);
    playing = { round: target.round, deadline: target.deadline };
  }

  function play({ kind, delayMs }: Moment) {
    const sound = loaded && soundFor(loaded, kind);
    if (!context || !sound) return;
    // 同点決勝でカウントダウンが鳴るときは、重ねない
    if (kind === "question" && target && loaded?.has(`countdown${target.seconds}` as SoundKind)) return;
    const delay = delayMs / 1000;
    // 次の音が始まる所で、前の音を止める
    for (const shot of shots) shot.stop(context.currentTime + delay);
    shots.push(start(sound.buffer, delay, 0));
  }

  function disable() {
    generation++;
    stop();
    stopShots();
    void context?.close();
    context = null;
    loaded = null;
    skipped = [];
  }

  return {
    get enabled() {
      return loaded !== null;
    },

    /** 音を出せても、読み込めずに鳴らない種類 */
    get skipped(): readonly SoundKind[] {
      return skipped;
    },

    /** 状態が届くたびに呼ぶ。大会を離れたら`null` */
    update(state: EventState | null) {
      const cue = state && cueOf(state);
      // 鳴らしていない間も数字と同じ時刻を持つ（途中で「音を出す」を押しても揃う）
      const previous = cue && target?.round === cue.round ? target.deadline : null;
      target = cue && {
        round: cue.round,
        seconds: cue.seconds,
        deadline: nextDeadline(previous, cue.remainingMs, performance.now()),
      };
      sync();
      const next = state && sceneOf(state);
      const moments = next ? momentsBetween(scene, next) : [];
      if (!next || (scene && sceneKey(scene) !== sceneKey(next))) stopShots();
      scene = next;
      moments.forEach(play);
    },

    async enable(eventId: string, key: string | null): Promise<EnableResult> {
      disable();
      if (!key) return "denied";
      const mine = generation;
      // awaitより前に作る。後では、ボタンの操作として扱われず音が出ないブラウザがある
      const created = new AudioContext();
      context = created;
      void created.resume();
      keepAwake(created);
      const get = (path: string) =>
        fetch(`/api/events/${eventId}/${path}`, {
          headers: { Authorization: `Bearer ${key}` },
          cache: "no-store",
        });
      let result: EnableResult = "failed";
      try {
        const listed = await get("sounds");
        if (listed.status === 401) result = "denied";
        else if (listed.ok) {
          const { sounds } = (await listed.json()) as SoundListResult;
          const read = await loadSounds(sounds, async (kind): Promise<Loaded> => {
            const response = await get(`sound?kind=${kind}`);
            if (!response.ok) throw new Error(String(response.status));
            const buffer = await created.decodeAudioData(await response.arrayBuffer());
            return { buffer, zeroMs: Number(response.headers.get(SOUND_ZERO_HEADER)) };
          });
          if (mine !== generation) return "failed";
          if (sounds.length === 0) result = "missing";
          else if (read.loaded.size > 0) {
            loaded = read.loaded;
            skipped = read.skipped;
            sync();
            return "ok";
          }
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
