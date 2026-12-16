/**
 * スクリーン画面の効果音。音源は `public/screen/sounds/`。いつ鳴らすかは `logic.ts` と `view.ts` が決め、
 * ここは再生と、オン・オフのボタン（Mキーでも切り替え）だけを持つ。
 *
 * ブラウザは、画面を操作するまで音を出させない。オンのまま開き直したときは、1回押すまで鳴らない。
 */
import type { SoundCue, SoundLoop } from "./logic.js";

export interface ScreenSound {
  cue(name: SoundCue): void;
  /** 繰り返す音を切り替える。`null`で止める。同じ値を何度渡してもよい */
  loop(name: SoundLoop | null): void;
}

const FILES: Record<SoundCue | SoundLoop, string> = {
  question: "question1.mp3",
  timer: "quiz-timer1.mp3",
  "timer-fast": "quiz-timer-x2-1.mp3",
  reveal: "jean1.mp3",
  correct: "correct1.mp3",
};
const STORAGE_KEY = "quiz-live:screen-sound";

function stored(): boolean {
  try {
    return window.localStorage.getItem(STORAGE_KEY) === "on";
  } catch {
    return false;
  }
}

function store(enabled: boolean) {
  try {
    window.localStorage.setItem(STORAGE_KEY, enabled ? "on" : "off");
  } catch {
    // 保存できなくても、開いている間は切り替えられる
  }
}

export function createSound(parent: HTMLElement): ScreenSound {
  let enabled = stored();
  let context: AudioContext | null = null;
  const buffers = new Map<string, AudioBuffer>();
  /** 画面が求めている、繰り返す音 */
  let wanted: SoundLoop | null = null;
  let looping: { name: SoundLoop; source: AudioBufferSourceNode } | null = null;
  /** 鳴っている1回だけの音。出題の音が終わるまで、繰り返す音は始めない */
  let single: { name: SoundCue; source: AudioBufferSourceNode } | null = null;

  const button = document.createElement("button");
  button.type = "button";
  button.className = "sound";

  const running = () => enabled && context?.state === "running";

  function play(buffer: AudioBuffer, loop: boolean) {
    const source = context!.createBufferSource();
    source.buffer = buffer;
    source.loop = loop;
    source.connect(context!.destination);
    source.start();
    return source;
  }

  function syncLoop() {
    const name = running() && single?.name !== "question" ? wanted : null;
    if (looping?.name === name) return;
    looping?.source.stop();
    looping = null;
    const buffer = name ? buffers.get(name) : undefined;
    if (name && buffer) looping = { name, source: play(buffer, true) };
  }

  function stopSingle() {
    const current = single;
    single = null;
    current?.source.stop();
  }

  function update() {
    button.textContent = !enabled ? "🔇 音を出す" : running() ? "🔊 音を消す" : "🔈 クリックで音を有効に";
    button.classList.toggle("on", running());
    button.classList.toggle("waiting", enabled && !running());
    if (!running()) stopSingle();
    syncLoop();
  }

  function load() {
    if (context) return;
    context = new AudioContext();
    context.addEventListener("statechange", update);
    for (const [name, file] of Object.entries(FILES)) {
      void fetch(`/screen/sounds/${file}`)
        .then((response) => {
          if (!response.ok) throw new Error(`${response.status}`);
          return response.arrayBuffer();
        })
        .then((data) => context!.decodeAudioData(data))
        .then((buffer) => {
          buffers.set(name, buffer);
          syncLoop();
        })
        .catch((error: unknown) => console.warn(`効果音を読み込めません: ${file}`, error));
    }
  }

  function unlock() {
    if (!enabled) return;
    load();
    void context!.resume().then(update);
  }

  function toggle() {
    // オンでもまだ鳴らせないときは、消さずに鳴らせるようにする
    enabled = !enabled || !running();
    store(enabled);
    unlock();
    update();
  }

  button.addEventListener("click", (event) => {
    event.stopPropagation();
    toggle();
    // フォーカスを残すと、スペースキーなどで意図せず切り替わる
    button.blur();
  });
  document.addEventListener("pointerdown", (event) => {
    if (event.target !== button) unlock();
  });
  document.addEventListener("keydown", (event) => {
    if (event.repeat || event.ctrlKey || event.metaKey || event.altKey) return;
    if (event.key.toLowerCase() === "m") toggle();
    else unlock();
  });

  if (enabled) load();
  update();
  parent.append(button);

  return {
    cue(name) {
      const buffer = buffers.get(name);
      if (!running() || !buffer) return;
      stopSingle();
      const source = play(buffer, false);
      single = { name, source };
      source.addEventListener("ended", () => {
        if (single?.source !== source) return;
        single = null;
        syncLoop();
      });
      syncLoop();
    },
    loop(name) {
      wanted = name;
      syncLoop();
    },
  };
}
