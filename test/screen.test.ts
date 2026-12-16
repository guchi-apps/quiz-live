import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  createSoundCues,
  isVerticalQuestion,
  joinUrl,
  paginate,
  parseEventId,
  revealStats,
  soundLoop,
  teamQrLayout,
  tiebreakColumns,
  tiebreakTargets,
  timerSegments,
  timerView,
  verticalRuns,
} from "../src/client/screen/logic";
import type { EventConfig } from "../src/shared/config";
import type { PlayerState, RevealView, ScreenState } from "../src/shared/protocol";
import { command, config, request, run, setup, state, stubOf, upload } from "./helpers";

describe("効果音", () => {
  const question = (phase: ScreenState["phase"], round = 1) =>
    ({ phase, question: { round }, reveal: null, tiebreak: null }) as unknown as ScreenState;
  const reveal = (highlightInMs: number | null, round = 1) =>
    ({ phase: "reveal", question: { round }, reveal: { highlightInMs }, tiebreak: null }) as unknown as ScreenState;
  const other = (phase: "idle" | "ranking") =>
    ({ phase, question: null, reveal: null, tiebreak: null }) as unknown as ScreenState;

  it("残り5秒からは倍速のタイマーにし、0と締め切り後は止める", () => {
    expect(soundLoop("question", 15_000)).toBe("timer");
    expect(soundLoop("question", 5_001)).toBe("timer");
    expect(soundLoop("question", 5_000)).toBe("timer-fast");
    expect(soundLoop("question", 1)).toBe("timer-fast");
    expect(soundLoop("question", 0)).toBeNull();
    expect(soundLoop("closed", 8_000)).toBeNull();
    expect(soundLoop("reveal", 8_000)).toBeNull();
  });

  it("出題・人数の表示・正解の強調で、1回ずつ鳴らす", () => {
    const cues = createSoundCues();
    expect(cues.observe(other("idle"))).toBeNull();
    expect(cues.observe(question("question"))).toBe("question");
    expect(cues.observe(question("question"))).toBeNull();
    expect(cues.observe(question("closed"))).toBeNull();
    expect(cues.observe(reveal(4500))).toBe("reveal");
    expect(cues.observe(reveal(3000))).toBeNull();
    expect(cues.highlighted(1)).toBe(true);
    expect(cues.highlighted(1)).toBe(false);
  });

  it("次の問題と、出し直し（roundが変わる）ではまた鳴らす", () => {
    const cues = createSoundCues();
    cues.observe(other("idle"));
    cues.observe(question("question"));
    cues.observe(reveal(4500));
    expect(cues.observe(question("question", 2))).toBe("question");
    expect(cues.observe(reveal(4500, 2))).toBe("reveal");
    expect(cues.highlighted(2)).toBe(true);
  });

  it("発表からランキングへ移って戻したときは、鳴らさない", () => {
    const cues = createSoundCues();
    cues.observe(question("question"));
    cues.observe(question("closed"));
    cues.observe(reveal(4500));
    expect(cues.highlighted(1)).toBe(true);
    cues.observe(other("ranking"));
    expect(cues.observe(reveal(0))).toBeNull();
    expect(cues.highlighted(1)).toBe(false);
  });

  it("締め切りから操作説明を映して戻したときは鳴らさず、その後の発表では鳴らす", () => {
    const cues = createSoundCues();
    cues.observe(other("idle"));
    cues.observe(question("question"));
    cues.observe(question("closed"));
    cues.observe(other("idle"));
    expect(cues.observe(question("closed"))).toBeNull();
    expect(cues.observe(reveal(4500))).toBe("reveal");
    expect(cues.highlighted(1)).toBe(true);
  });

  it("開き直した直後は、起きた後のことを鳴らさない", () => {
    const asking = createSoundCues();
    expect(asking.observe(question("question"))).toBeNull();

    const revealed = createSoundCues();
    expect(revealed.observe(reveal(0))).toBeNull();
    expect(revealed.highlighted(1)).toBe(false);

    // 強調の前に開き直したなら、正解の音はこれから
    const waiting = createSoundCues();
    expect(waiting.observe(reveal(2000))).toBeNull();
    expect(waiting.highlighted(1)).toBe(true);
  });

  it("司会の操作で正解を出す大会でも、強調したときに鳴らす", () => {
    const cues = createSoundCues();
    cues.observe(question("closed"));
    expect(cues.observe(reveal(null))).toBe("reveal");
    expect(cues.observe(reveal(0))).toBeNull();
    expect(cues.highlighted(1)).toBe(true);
  });

  it("同点決勝も、結果の画面に移ったときと結果が開いたときに鳴らす", () => {
    const tiebreak = (phase: ScreenState["phase"], highlightInMs?: number) =>
      ({
        phase,
        question: null,
        reveal: null,
        tiebreak: { round: 7, result: highlightInMs === undefined ? null : { highlightInMs } },
      }) as unknown as ScreenState;
    const cues = createSoundCues();
    cues.observe(other("ranking"));
    expect(cues.observe(tiebreak("question"))).toBe("question");
    expect(cues.observe(tiebreak("closed"))).toBeNull();
    expect(cues.observe(tiebreak("reveal", 3000))).toBe("reveal");
    expect(cues.highlighted(7)).toBe(true);
  });
});

describe("スクリーン画面の計算", () => {
  it("36文字を超える問題文と改行のある問題文は、縦書きにしない", () => {
    expect(isVerticalQuestion("あ".repeat(36))).toBe(true);
    expect(isVerticalQuestion("あ".repeat(37))).toBe(false);
    expect(isVerticalQuestion("上\n下")).toBe(false);
  });

  it("縦書きでは、2桁までの数字だけを立てる", () => {
    expect(verticalRuns("第12回は86,400秒!?")).toEqual([
      { text: "第", upright: false },
      { text: "12", upright: true },
      { text: "回は", upright: false },
      { text: "86,400", upright: false },
      { text: "秒", upright: false },
      { text: "!?", upright: true },
    ]);
  });

  it("区切りは30秒まで1秒ごとで、超えるとまとめて30個以内にする", () => {
    expect(timerSegments(15)).toEqual({ unit: 1, count: 15 });
    expect(timerSegments(30)).toEqual({ unit: 1, count: 30 });
    expect(timerSegments(31)).toEqual({ unit: 2, count: 16 });
    expect(timerSegments(60)).toEqual({ unit: 2, count: 30 });
    expect(timerSegments(61)).toEqual({ unit: 5, count: 13 });
    expect(timerSegments(151)).toEqual({ unit: 10, count: 16 });
    expect(timerSegments(600)).toEqual({ unit: 20, count: 30 });
  });

  it("残り時間から数字と点いている区切りの数を決める", () => {
    expect(timerView(15000, 15)).toEqual({ number: 15, lit: 15, low: false });
    expect(timerView(5000, 15)).toEqual({ number: 5, lit: 5, low: true });
    // 割り切れない秒数は、最初に消える区切りが余りの秒数だけになる
    expect(timerView(45000, 45)).toEqual({ number: 45, lit: 23, low: false });
    expect(timerView(44000, 45)).toEqual({ number: 44, lit: 22, low: false });
    expect(timerView(60000, 61)).toEqual({ number: 60, lit: 12, low: false });
    expect(timerView(-100, 15)).toEqual({ number: 0, lit: 0, low: true });
  });

  it("正解率は回答した人を分母にする", () => {
    expect(revealStats([3, 1, 0, 0], 1)).toEqual({ answered: 4, rate: 75 });
    expect(revealStats([0, 0], 2)).toEqual({ answered: 0, rate: null });
  });

  it("参加URLと大会IDを組み立てる", () => {
    expect(joinUrl("https://example.com", "demo", null)).toBe("https://example.com/e/demo");
    expect(joinUrl("https://example.com", "demo", "red")).toBe("https://example.com/e/demo/t/red");
    expect(parseEventId("")).toBeNull();
    expect(parseEventId("?event=party-1")).toBe("party-1");
    expect(parseEventId("?event=../x")).toBeNull();
  });

  it("チームのQRコードは段を増やし、多ければ1画面の数を固定する", () => {
    expect(teamQrLayout(4)).toMatchObject({ rows: 1, columns: 4 });
    expect(teamQrLayout(8)).toMatchObject({ rows: 2, columns: 4 });
    expect(teamQrLayout(50)).toEqual(teamQrLayout(12));
    expect(teamQrLayout(50).size).toBeGreaterThanOrEqual(190);
  });

  it("ランキングを組に分ける", () => {
    expect(paginate([1, 2, 3], 2)).toEqual([[1, 2], [3]]);
    expect(paginate([], 2)).toEqual([]);
  });
});

describe("正解を強調するまでの時間", () => {
  const highlight = async (eventId: string) =>
    ((await state<ScreenState>(eventId, "screen")).reveal as RevealView).highlightInMs;

  it("人数を読む時間と設定の間を足した残りを送る", async () => {
    await setup("highlight", { revealDelaySeconds: 10 });
    await run("highlight", { type: "open" }, { type: "close" }, { type: "reveal" });
    const remaining = await highlight("highlight");
    expect(remaining).toBeGreaterThan(10_000);
    expect(remaining).toBeLessThanOrEqual(11_500);
  });

  it("項目が無い保存済みの設定では3秒にする", async () => {
    await setup("highlight-old");
    await runInDurableObject(stubOf("highlight-old"), (_, ctx) => {
      const saved: Partial<EventConfig> = ctx.storage.kv.get<EventConfig>("config")!;
      delete saved.revealDelaySeconds;
      ctx.storage.kv.put("config", saved);
    });
    await run("highlight-old", { type: "open" }, { type: "close" }, { type: "reveal" });
    const remaining = await highlight("highlight-old");
    expect(remaining).toBeGreaterThan(3000);
    expect(remaining).toBeLessThanOrEqual(4500);
  });
});

describe("司会の操作で正解を強調する大会", () => {
  const highlight = async (eventId: string) =>
    ((await state<ScreenState>(eventId, "screen")).reveal as RevealView).highlightInMs;

  it("押されるまでは強調を待ち（null）、押すと人数を読む時間が過ぎた時点で強調する", async () => {
    await setup("manual", { revealHighlight: "manual", revealDelaySeconds: 10 });
    await run("manual", { type: "open" }, { type: "close" }, { type: "reveal" });
    expect(await highlight("manual")).toBeNull();

    await run("manual", { type: "highlight" });
    // 設定の間（10秒）は使わない。人数を読む時間の残りだけ
    const remaining = await highlight("manual");
    expect(remaining).not.toBeNull();
    expect(remaining!).toBeLessThanOrEqual(1500);

    // 次の発表では、また押されるまで待つ
    await run("manual", { type: "open" }, { type: "close" }, { type: "reveal" });
    expect(await highlight("manual")).toBeNull();
  });

  it("押されるまで、参加者へは正解と順位を送らない", async () => {
    const id = await setup("manual-hidden", { revealHighlight: "manual" });
    const player = () => state<PlayerState>("manual-hidden", "player", id);
    await run("manual-hidden", { type: "open" }, { type: "close" }, { type: "reveal" });
    const held = await player();
    expect(held).toMatchObject({ phase: "reveal", reveal: null, me: { standing: null } });
    expect(JSON.stringify(held)).not.toContain("ヒミツの解説");

    await run("manual-hidden", { type: "highlight" });
    expect(await player()).toMatchObject({
      reveal: { answer: 3, note: "ヒミツの解説" },
      me: { standing: { rank: 1 } },
    });
  });

  it("同点決勝も、押されるまで参加者へは結果と順位を送らない", async () => {
    const id = await setup("manual-tiebreak", { revealHighlight: "manual" });
    await stubOf("manual-tiebreak").addParticipant({ nickname: "はなこ", teamCode: null, recoveryHash: "hash2" });
    const player = () => state<PlayerState>("manual-tiebreak", "player", id);
    await run("manual-tiebreak", { type: "open" }, { type: "close" }, { type: "reveal" });
    await run("manual-tiebreak", { type: "openTiebreak" }, { type: "close" }, { type: "reveal" });
    const held = await player();
    expect(held.tiebreak).toMatchObject({ result: null });
    expect(held.me?.standing).toBeNull();
    // スクリーンには、強調を待つ形で届く
    const screen = await state<ScreenState>("manual-tiebreak", "screen");
    expect(screen.tiebreak?.result).toMatchObject({ answer: 333, highlightInMs: null });

    await run("manual-tiebreak", { type: "highlight" });
    const shown = await player();
    expect(shown.tiebreak?.result?.answer).toBe(333);
    expect(shown.me?.standing).not.toBeNull();
  });

  it("正解発表の間しか使えず、自動の大会では何もしない", async () => {
    await setup("manual-phase", { revealHighlight: "manual" });
    expect((await command("manual-phase", { type: "highlight" })).status).toBe(409);
    await setup("auto-highlight");
    await run("auto-highlight", { type: "open" }, { type: "close" }, { type: "reveal" });
    const before = await highlight("auto-highlight");
    await run("auto-highlight", { type: "highlight" });
    expect(await highlight("auto-highlight")).toBeLessThanOrEqual(before!);
    expect(await highlight("auto-highlight")).toBeGreaterThan(3000);
  });
});

describe("同点決勝の表示", () => {
  const entry = (rank: number) => ({ rank, nickname: `p${rank}`, color: null, by: null, value: rank });

  it("対象の順位と人数", () => {
    expect(tiebreakTargets([{ rank: 1, count: 2 }, { rank: 3, count: 3 }])).toBe("1位 2人・3位 3人");
  });

  it("組ごとに列を分け、載せきれない人数は組の最後の列に出す", () => {
    const columns = tiebreakColumns(
      [
        { rank: 1, count: 12, entries: [1, 2, 3, 4, 5].map(entry) },
        { rank: 13, count: 2, entries: [13, 14].map(entry) },
      ],
      3,
    );
    expect(columns.map((c) => [c.rank, c.entries.length, c.others])).toEqual([
      [1, 3, 0],
      [1, 2, 7],
      [13, 2, 0],
    ]);
  });
});

describe("待機画面の参加方法", () => {
  const teams = [
    { code: "red", name: "赤", color: "#ff0000" },
    { code: "blue", name: "青", color: "#0000ff" },
  ];
  let sent = 0;
  const register = (eventId: string, nickname: string, teamCode: string | null) =>
    request(`/api/events/${eventId}/participants`, {
      method: "POST",
      body: JSON.stringify({ requestId: `request-id-${String(++sent).padStart(6, "0")}`, nickname, teamCode }),
    });

  it("共通のQRコードで選んだチームに登録し、待機中はチームごとの人数を送る", async () => {
    await upload("screen-select", config({ mode: "team", teams, teamJoin: "select", screenQr: false }));
    expect((await register("screen-select", "はなこ", "blue")).status).toBe(200);
    expect((await register("screen-select", "たろう", "blue")).status).toBe(200);
    expect((await register("screen-select", "じろう", "red")).status).toBe(200);
    // チームを選ばずに送ったものは断る
    expect((await register("screen-select", "さぶろう", null)).status).not.toBe(200);

    const screen = await state<ScreenState>("screen-select", "screen");
    expect(screen).toMatchObject({ teamJoin: "select", screenQr: false, teamCounts: [1, 2] });
    await runInDurableObject(stubOf("screen-select"), (_, ctx) => {
      expect(ctx.storage.kv.get<EventConfig>("config")).toMatchObject({ teamJoin: "select", screenQr: false });
    });

    await run("screen-select", { type: "open" });
    expect((await state<ScreenState>("screen-select", "screen")).teamCounts).toEqual([]);
  });

  it("初期値の項目は保存せず、読むときにチームごとのQRコードを出す形で補う", async () => {
    await setup("screen-old", { mode: "team", teams, teamJoin: "url", screenQr: true });
    // 前の版へ戻しても、知らない項目で入力ページの保存が断られないように
    await runInDurableObject(stubOf("screen-old"), (_, ctx) => {
      const saved = ctx.storage.kv.get<EventConfig>("config")!;
      expect("teamJoin" in saved || "screenQr" in saved).toBe(false);
    });
    expect(await state<ScreenState>("screen-old", "screen")).toMatchObject({
      teamJoin: "url",
      screenQr: true,
    });
  });
});
