import { buildCsv } from "../src/server/export";
import { describe, expect, it } from "vitest";
import { emptyDraft, fromConfig, toInput } from "../src/client/admin/editor-model";
import { computeStandings, type ScoringInput } from "../src/server/scoring";
import { parseConfig, type EventConfig } from "../src/shared/config";
import type { AdminState } from "../src/shared/protocol";
import { answer, command, config as baseConfig, elapse, run, state, stubOf, upload } from "./helpers";

const parsed = (input: unknown): EventConfig => {
  const result = parseConfig(input);
  if (!result.ok) throw new Error(result.errors.join("\n"));
  return result.config;
};

function configOf(overrides: Record<string, unknown> = {}) {
  return parsed(
    baseConfig({
      questions: [
        { q: "1", choices: ["あ", "い"], answer: 1 },
        { q: "2", choices: ["あ", "い"], answer: 1 },
      ],
      tiebreak: { type: "time", upToRank: 3 },
      ...overrides,
    }),
  );
}

/**
 * `sheet`は参加者ID → 問題ごとの回答時間（ミリ秒。負は不正解、`null`は未回答）。
 * IDの1文字目をチームコードにする
 */
function score(sheet: Record<string, (number | null)[]>, config: EventConfig = configOf()) {
  const input: ScoringInput = {
    config,
    questions: config.questions,
    revealed: [1, 2],
    participants: Object.keys(sheet).map((id) => ({
      id,
      nickname: id,
      teamCode: config.mode === "team" ? id[0]! : null,
    })),
    answers: Object.entries(sheet).flatMap(([participantId, times]) =>
      times.flatMap((ms, index) =>
        ms === null
          ? []
          : [{ participantId, question: index + 1, choice: ms >= 0 ? 1 : 2, elapsedMs: Math.abs(ms) }],
      ),
    ),
  };
  return computeStandings(input);
}

const ranks = (standings: ReturnType<typeof score>) =>
  standings.individuals.map(({ participantId, rank }) => [participantId, rank]);

describe("同点を回答時間で分ける（個人戦）", () => {
  it("同じ点数の人を、正解した問題の回答時間の合計が短い順に並べる", () => {
    // b は2問目を不正解（その回答時間は数えない）。c と d は合計が同じ。
    // b と e は4位で、対象（3位まで）の外なので分けない
    const standings = score({
      a: [3000, 4000],
      b: [500, -100],
      c: [1000, 2000],
      d: [1500, 1500],
      e: [800, null],
    });
    expect(ranks(standings)).toEqual([
      ["c", 1],
      ["d", 1],
      ["a", 3],
      ["b", 4],
      ["e", 4],
    ]);
    // 出題する同点決勝は無い
    expect(standings.ties).toEqual([]);
  });

  it("対象にする順位より下の同点は分けない", () => {
    const standings = score(
      { a: [100, 100], b: [9000, -1], c: [5000, -1], d: [1000, -1] },
      configOf({ tiebreak: { type: "time", upToRank: 1 } }),
    );
    expect(ranks(standings)).toEqual([
      ["a", 1],
      ["b", 2],
      ["c", 2],
      ["d", 2],
    ]);
  });

  it("数値の予想・行わない大会では回答時間で分けない", () => {
    for (const tiebreak of [{ type: "numeric", upToRank: 3 }, { type: "none" }]) {
      const standings = score({ a: [3000, 4000], b: [100, 100] }, configOf({ tiebreak }));
      expect(ranks(standings)).toEqual([
        ["a", 1],
        ["b", 1],
      ]);
    }
  });

  it("回答時間の記録が無い正解がある人は、同点の中で最後に並べる", () => {
    const config = configOf();
    const times: Record<string, (number | null)[]> = { a: [null, 100], b: [4000, 5000], c: [1000, 2000], d: [null, null] };
    const standings = computeStandings({
      config,
      questions: config.questions,
      revealed: [1, 2],
      participants: Object.keys(times).map((id) => ({ id, nickname: id, teamCode: null })),
      answers: Object.entries(times).flatMap(([participantId, list]) =>
        list.map((elapsedMs, index) => ({ participantId, question: index + 1, choice: 1, elapsedMs })),
      ),
    });
    expect(ranks(standings)).toEqual([
      ["c", 1],
      ["b", 2],
      ["a", 3],
      ["d", 3],
    ]);
  });

  it("足切りで脱落した人どうしの同点は分けない", () => {
    const config = configOf();
    const standings = computeStandings({
      config,
      questions: config.questions,
      revealed: [1, 2],
      participants: ["a", "b", "c", "d"].map((id) => ({ id, nickname: id, teamCode: null })),
      answers: [
        { participantId: "a", question: 1, choice: 1, elapsedMs: 900 },
        { participantId: "b", question: 1, choice: 1, elapsedMs: 100 },
        { participantId: "c", question: 2, choice: 1, elapsedMs: 900 },
        { participantId: "d", question: 2, choice: 1, elapsedMs: 100 },
      ],
      cuts: [{ after: 1, rule: { type: "points", value: 1 }, minScore: 1, scores: { a: 1, b: 1, c: 0, d: 0 } }],
    });
    expect(ranks(standings)).toEqual([
      ["b", 1],
      ["a", 2],
      ["c", 3],
      ["d", 3],
    ]);
  });
});

describe("同点を回答時間で分ける（チーム戦）", () => {
  const teams = [
    { code: "a", name: "A", color: "#d7263d" },
    { code: "b", name: "B", color: "#1b6ca8" },
  ];
  const teamRanks = (standings: ReturnType<typeof score>) => standings.teams.map(({ code, rank }) => [code, rank]);

  it("平均の大会は、メンバーの合計の平均で比べる", () => {
    const config = configOf({ mode: "team", teams, teamScoring: "average" });
    // A: 平均1点・時間の平均 (1000 + 3000) / 2 = 2000。B: 平均1点・時間の平均 2500
    const standings = score({ a1: [1000, -1], a2: [3000, -1], b1: [2500, -1] }, config);
    expect(teamRanks(standings)).toEqual([
      ["a", 1],
      ["b", 2],
    ]);
    // 個人の順位の同点は分けない
    expect(ranks(standings)).toEqual([
      ["a1", 1],
      ["a2", 1],
      ["b1", 1],
    ]);
  });

  it("合計の大会は、メンバーの合計の総和で比べる", () => {
    const config = configOf({ mode: "team", teams, teamScoring: "sum" });
    // A: 2点・時間 1000 + 3000。B: 2点・時間 2500 + 1000
    const standings = score({ a1: [1000, -1], a2: [3000, -1], b1: [2500, 1000] }, config);
    expect(teamRanks(standings)).toEqual([
      ["b", 1],
      ["a", 2],
    ]);
  });

  it.each(["average", "sum", "shared"])("回答時間の記録が無い正解があるチームは後にする（%s）", (teamScoring) => {
    const config = configOf({ mode: "team", teams, teamScoring });
    const standings = computeStandings({
      config,
      questions: config.questions,
      revealed: [1, 2],
      participants: ["a1", "b1"].map((id) => ({ id, nickname: id, teamCode: id[0]! })),
      answers: [
        { participantId: "a1", question: 1, choice: 1, elapsedMs: null },
        { participantId: "b1", question: 1, choice: 1, elapsedMs: 9000 },
      ],
    });
    expect(teamRanks(standings)).toEqual([
      ["b", 1],
      ["a", 2],
    ]);
  });

  it("回答時間の記録が無い正解がある人には、合計を出さない印を付ける", () => {
    const config = configOf();
    const standings = computeStandings({
      config,
      questions: config.questions,
      revealed: [1, 2],
      participants: ["a1", "b1"].map((id) => ({ id, nickname: id, teamCode: null })),
      answers: [
        { participantId: "a1", question: 1, choice: 1, elapsedMs: null },
        { participantId: "b1", question: 1, choice: 1, elapsedMs: 9000 },
      ],
    });
    expect(standings.individuals.map(({ participantId, untimed }) => [participantId, untimed])).toEqual([
      ["b1", undefined],
      ["a1", true],
    ]);
    const csv = buildCsv("ranking", {
      config,
      standings,
      participants: [],
      answers: new Map(),
      guesses: new Map(),
    });
    expect(csv).toContain("b1,,1,1,9.00");
    expect(csv).not.toContain("0.00");
  });

  it("1チーム1回答の大会は、チームの回答の時間の合計で比べる", () => {
    const config = configOf({ mode: "team", teams, teamScoring: "shared" });
    // 回答はチームに1つ（押した人の行）。A: 600 + 700、B: 1000 + 200
    const standings = score({ a1: [600, null], a2: [null, 700], b1: [1000, 200] }, config);
    expect(teamRanks(standings)).toEqual([
      ["b", 1],
      ["a", 2],
    ]);
  });
});

describe("設定と入力ページ", () => {
  it("回答時間の設定を読み、入力ページの下書きと行き来できる", () => {
    const saved = configOf();
    expect(saved.tiebreak).toEqual({ type: "time", upToRank: 3 });
    const draft = fromConfig(saved);
    expect(draft.tiebreakBy).toBe("time");
    expect(parsed(toInput(draft))).toEqual(saved);
  });

  it("新しい大会は数値の予想、行わないにすると決め方にかかわらず行わない", () => {
    const draft = emptyDraft();
    expect(draft.tiebreakBy).toBe("numeric");
    draft.tiebreakBy = "time";
    draft.tiebreakRank = "0";
    expect(toInput(draft).tiebreak).toEqual({ type: "none" });
  });

  it("知らない決め方は誤りにする", () => {
    expect(parseConfig(baseConfig({ tiebreak: { type: "fast", upToRank: 3 } })).ok).toBe(false);
  });
});

describe("回答時間で決める大会の進行", () => {
  it("同じ点数の人は回答の速い順に並び、数値予想問題は出せない", async () => {
    const eventId = "time-tb-flow";
    expect(
      (
        await upload(
          eventId,
          baseConfig({
            tiebreak: { type: "time", upToRank: 3 },
            tiebreakQuestions: [{ q: "高さは？", answer: 333, unit: "m" }],
          }),
        )
      ).status,
    ).toBe(200);
    const ids: string[] = [];
    for (const nickname of ["はなこ", "たろう", "さくら"]) {
      ids.push(await stubOf(eventId).addParticipant({ nickname, teamCode: null, recoveryHash: nickname }));
    }
    await run(eventId, { type: "open" });
    const { round } = (await state(eventId, "screen")).question!;
    // たろうは出題から1秒、はなこは4秒で正解。さくらは不正解
    await elapse(eventId, 1000);
    await answer(eventId, ids[1]!, "time-tb-1", round, 3);
    await elapse(eventId, 3000);
    await answer(eventId, ids[0]!, "time-tb-0", round, 3);
    await answer(eventId, ids[2]!, "time-tb-2", round, 1);
    await run(eventId, { type: "close" }, { type: "reveal" });

    const admin = await state<AdminState>(eventId, "admin");
    expect(admin.ranking.entries.map(({ nickname, rank }) => [nickname, rank])).toEqual([
      ["たろう", 1],
      ["はなこ", 2],
      ["さくら", 3],
    ]);
    expect(admin.ties).toEqual([]);

    const response = await command(eventId, { type: "openTiebreak" });
    expect(response.status).not.toBe(200);
    expect(JSON.stringify(await response.json())).toContain("回答時間で決める設定");
  });
});
