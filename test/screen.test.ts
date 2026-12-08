import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  joinUrl,
  paginate,
  parseEventId,
  revealStats,
  teamQrLayout,
  tiebreakColumns,
  tiebreakTargets,
  timerView,
} from "../src/client/screen/logic";
import type { EventConfig } from "../src/shared/config";
import type { RevealView, ScreenState } from "../src/shared/protocol";
import { run, setup, state, stubOf } from "./helpers";

describe("スクリーン画面の計算", () => {
  it("残り時間から数字と電飾の数を決める", () => {
    expect(timerView(15000, 15)).toEqual({ number: 15, lit: 30, low: false });
    expect(timerView(5000, 15)).toEqual({ number: 5, lit: 10, low: true });
    expect(timerView(-100, 15)).toEqual({ number: 0, lit: 0, low: true });
  });

  it("正解率は回答した人を分母にする", () => {
    expect(revealStats([3, 1, 0, 0], 1)).toEqual({
      answered: 4,
      rate: 75,
      heights: [100, (1 / 3) * 100, 0, 0],
    });
    expect(revealStats([0, 0], 2)).toEqual({ answered: 0, rate: null, heights: [0, 0] });
  });

  it("参加URLと大会IDを組み立てる", () => {
    expect(joinUrl("https://example.com", "demo", null)).toBe("https://example.com/e/demo");
    expect(joinUrl("https://example.com", "demo", "red")).toBe("https://example.com/e/demo/t/red");
    expect(parseEventId("")).toBe("demo");
    expect(parseEventId("?event=party-1")).toBe("party-1");
    expect(parseEventId("?event=../x")).toBeNull();
  });

  it("チームのQRコードは、数が増えると段を増やす", () => {
    expect(teamQrLayout(4)).toMatchObject({ rows: 1, columns: 4, showUrl: true });
    expect(teamQrLayout(8)).toMatchObject({ rows: 2, columns: 4, showUrl: true });
    expect(teamQrLayout(8).size).toBeGreaterThanOrEqual(150);
    expect(teamQrLayout(50).size).toBeGreaterThan(0);
  });

  it("ランキングを組に分ける", () => {
    expect(paginate([1, 2, 3], 2)).toEqual([[1, 2], [3]]);
    expect(paginate([], 2)).toEqual([]);
  });
});

describe("正解を強調するまでの時間", () => {
  const highlight = async (eventId: string) =>
    ((await state<ScreenState>(eventId, "screen")).reveal as RevealView).highlightInMs;

  it("棒グラフの時間と設定の間を足した残りを送る", async () => {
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

describe("同点決勝の表示", () => {
  const entry = (rank: number) => ({ rank, nickname: `p${rank}`, teamName: null, value: rank });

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
