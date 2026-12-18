/**
 * 大会の一覧の、効果音の試聴と開始時刻合わせ。カウントダウンの音は、スクリーンと同じ残り時間の表示と
 * 一緒に動かす。鳴らす位置の計算は本番と同じ`playback`、数字はスクリーンと同じ`timerView`を使う。
 * 出来事の音（秒数なし）は、頭から鳴らすだけ
 */
import { leadMs } from "../../shared/config.js";
import { keepAwake } from "../common/keep-awake.js";
import { playback } from "../common/sound-model.js";
import { timerSegments, timerView } from "../screen/logic.js";
import { shiftEarlier, startLabel } from "./sound-tuner-model.js";

const END_MS = 3000;
/** 出力が起きるまで、最初の1回だけ待つ時間 */
const WARM_UP_MS = 500;

const element = <T extends Element = HTMLElement>(id: string) =>
  document.getElementById(id) as unknown as T;

export function createSoundTuner(save: (zeroMs: number) => Promise<void>) {
  const timer = element("sound-timer");
  const number = timer.querySelector("b")!;
  let arcs: SVGCircleElement[] = [];
  /** 表示中の音の制限時間。出来事の音は`null` */
  let limit: number | null = null;
  const fullMs = () => (limit ?? 0) * 1000;

  function drawRing(seconds: number) {
    const { count } = timerSegments(seconds);
    arcs = Array.from({ length: count }, (_, index) => {
      const arc = document.createElementNS("http://www.w3.org/2000/svg", "circle");
      const around = 2 * Math.PI * 164;
      const gap = 9;
      const length = around / count - gap;
      for (const [name, value] of Object.entries({
        cx: 180,
        cy: 180,
        r: 164,
        "stroke-dasharray": `${length} ${around - length}`,
        transform: `rotate(${(360 / count) * index - 90 + (180 * gap) / around} 180 180)`,
      })) {
        arc.setAttribute(name, String(value));
      }
      return arc;
    });
    timer.querySelector("svg")!.replaceChildren(...arcs);
  }

  const canvas = element<HTMLCanvasElement>("sound-wave");
  const head = element("sound-head");
  const startMark = element("sound-mark-start");
  const zeroMark = element("sound-mark-zero");
  const playFull = element<HTMLButtonElement>("sound-play");
  const playEnd = element<HTMLButtonElement>("sound-play-end");
  const saveButton = element<HTMLButtonElement>("sound-save");
  const resetButton = element<HTMLButtonElement>("sound-reset");
  const steps = [...document.querySelectorAll<HTMLButtonElement>("[data-earlier]")];

  let buffer: AudioBuffer | null = null;
  let context: AudioContext | null = null;
  let warmedUp: Promise<unknown> | null = null;
  let source: AudioBufferSourceNode | null = null;
  let savedZeroMs = 0;
  let zeroMs = 0;
  let saving = false;
  /** 試聴中だけある。`deadline`は画面が0になる時刻（`performance.now()`の時刻） */
  let playing: { deadline: number; frame: number } | null = null;
  /** 読み込み・再生の準備中に止められたときに、古い続きを捨てる */
  let loadGeneration = 0;
  let playGeneration = 0;

  function showTimer(remainingMs: number) {
    if (limit === null) return;
    const view = timerView(remainingMs, limit);
    number.textContent = String(view.number);
    timer.classList.toggle("low", view.low);
    arcs.forEach((arc, index) => arc.classList.toggle("off", index >= view.lit));
  }

  function place(mark: HTMLElement, ms: number) {
    const ratio = buffer ? ms / (buffer.duration * 1000) : 0;
    mark.style.left = `${Math.min(1, Math.max(0, ratio)) * 100}%`;
  }

  function render() {
    if (limit !== null) {
      const label = startLabel(zeroMs, limit);
      element("sound-start").textContent = label.value;
      element("sound-start-detail").textContent = label.detail;
      startMark.querySelector("span")!.textContent = `画面 ${limit}`;
      place(startMark, zeroMs - fullMs());
      place(zeroMark, zeroMs);
    }
    saveButton.disabled = resetButton.disabled = saving || zeroMs === savedZeroMs;
    for (const step of steps) {
      step.disabled = saving || shiftEarlier(zeroMs, Number(step.dataset.earlier)) === zeroMs;
    }
    playFull.textContent = playing ? "■ 止める" : limit === null ? "▶ 鳴らす" : "▶ 画面と一緒に鳴らす";
    playEnd.textContent = `▶ 残り${END_MS / 1000}秒から`;
  }

  function silence() {
    source?.stop();
    source?.disconnect();
    source = null;
  }

  function stop() {
    playGeneration++;
    silence();
    if (playing) cancelAnimationFrame(playing.frame);
    playing = null;
    head.hidden = true;
    showTimer(fullMs());
    render();
  }

  /** 今の`zeroMs`で、試聴中の画面に合わせて鳴らす */
  function sound() {
    silence();
    if (!context || !buffer || !playing) return;
    // 出来事の音は合わせる相手が無いので、頭から鳴らす（出力の遅れや経過の分も飛ばさない）
    const latencyMs = (context.outputLatency || context.baseLatency || 0) * 1000;
    const at =
      limit === null
        ? { delay: 0, offset: 0 }
        : playback(playing.deadline - performance.now(), zeroMs, buffer.duration * 1000, latencyMs);
    if (!at) return;
    source = context.createBufferSource();
    source.buffer = buffer;
    source.connect(context.destination);
    source.start(context.currentTime + at.delay, at.offset);
  }

  function frame() {
    if (!playing || !buffer) return;
    const remainingMs = playing.deadline - performance.now();
    const position = zeroMs - remainingMs;
    if (remainingMs <= 0 && position >= buffer.duration * 1000) return stop();
    showTimer(remainingMs);
    head.hidden = position < 0 || position > buffer.duration * 1000;
    place(head, position);
    playing.frame = requestAnimationFrame(frame);
  }

  async function play(fromMs: number) {
    stop();
    if (!buffer) return;
    const mine = playGeneration;
    // awaitより前に作る。後では、ボタンの操作として扱われず音が出ないブラウザがある
    context ??= new AudioContext();
    try {
      await context.resume();
      if (!warmedUp) {
        keepAwake(context);
        warmedUp = new Promise((resolve) => setTimeout(resolve, WARM_UP_MS));
      }
      await warmedUp;
    } catch {
      // 鳴らせなくても、画面の動きは見せる
    }
    if (mine !== playGeneration) return;
    playing = { deadline: performance.now() + fromMs, frame: 0 };
    sound();
    frame();
    render();
  }

  function change(next: number) {
    zeroMs = next;
    if (playing) sound();
    render();
  }

  function drawWave(decoded: AudioBuffer) {
    const width = 600;
    const height = 74;
    canvas.width = width;
    canvas.height = height;
    const pen = canvas.getContext("2d");
    if (!pen) return;
    pen.clearRect(0, 0, width, height);
    pen.fillStyle = "#6470b5";
    const samples = decoded.getChannelData(0);
    const bars = 120;
    const size = Math.floor(samples.length / bars);
    const peaks = Array.from({ length: bars }, (_, bar) => {
      let peak = 0;
      for (let i = bar * size; i < (bar + 1) * size; i++) peak = Math.max(peak, Math.abs(samples[i]!));
      return peak;
    });
    const loudest = Math.max(...peaks) || 1;
    peaks.forEach((peak, bar) => {
      const tall = Math.max(2, (peak / loudest) * (height - 24));
      pen.fillRect(bar * (width / bars), (height - tall) / 2 + 6, width / bars - 2, tall);
    });
  }

  playFull.addEventListener("click", () => (playing ? stop() : void play(fullMs() + (limit === null ? 0 : leadMs(limit)))));
  playEnd.addEventListener("click", () => void play(END_MS));
  for (const step of steps) {
    step.addEventListener("click", () => change(shiftEarlier(zeroMs, Number(step.dataset.earlier))));
  }
  resetButton.addEventListener("click", () => change(savedZeroMs));
  saveButton.addEventListener("click", async () => {
    saving = true;
    render();
    try {
      await save(zeroMs);
    } finally {
      saving = false;
      render();
    }
  });

  return {
    /** 登録してある音源と位置を読み込む。`null`なら未登録 */
    async load(registered: { blob: Blob; zeroMs: number; seconds: number | null } | null) {
      const mine = ++loadGeneration;
      buffer = null;
      if (registered) {
        limit = registered.seconds;
        if (limit !== null) drawRing(limit);
        element("sound-registered").classList.toggle("oneshot", limit === null);
      }
      stop();
      if (!registered) return;
      savedZeroMs = zeroMs = registered.zeroMs;
      render();
      const length = element("sound-length");
      length.textContent = "読み込んでいます…";
      playFull.disabled = playEnd.disabled = true;
      try {
        // 波形と長さのために読むだけなので、操作を待たずに作れるほうを使う
        const decoded = await new OfflineAudioContext(1, 1, 44_100).decodeAudioData(
          await registered.blob.arrayBuffer(),
        );
        if (mine !== loadGeneration) return;
        buffer = decoded;
        playFull.disabled = playEnd.disabled = false;
        length.textContent = `${decoded.duration.toFixed(1)}秒`;
        drawWave(decoded);
        render();
      } catch {
        if (mine !== loadGeneration) return;
        canvas.width = 0;
        length.textContent = "このブラウザでは再生できませんでした";
      }
    },
  };
}
