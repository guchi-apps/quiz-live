import { describe, expect, it } from "vitest";
import sample from "../events/sample.json";
import { parseConfig } from "../src/shared/config";

describe("大会の設定形式", () => {
  it("サンプルの大会を読み込める", () => {
    expect(parseConfig(sample)).toMatchObject({ ok: true });
  });

  it("省略した項目には初期値が入る", () => {
    const result = parseConfig({
      title: "最小",
      questions: [{ q: "問題", choices: ["〇", "×"], answer: 2 }],
    });
    expect(result).toMatchObject({
      ok: true,
      config: {
        mode: "individual",
        teamScoring: "average",
        defaultSeconds: 15,
        graceSeconds: 10,
        allowChange: false,
        rankingSize: 10,
        revealDelaySeconds: 3,
        tiebreak: { type: "numeric", upToRank: 3 },
        questions: [{ points: 1, seconds: 15, note: null }],
        tiebreakQuestions: [],
      },
    });
  });

  it("チーム戦にはチームが要る", () => {
    const result = parseConfig({
      title: "チーム戦",
      mode: "team",
      questions: [{ q: "問題", choices: ["〇", "×"], answer: 1 }],
    });
    expect(result.ok).toBe(false);
  });
});
