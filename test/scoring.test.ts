import { describe, expect, it } from "vitest";
import { computeStandings, type ScoringInput } from "../src/server/scoring";
import { parseConfig } from "../src/shared/config";
import { config as baseConfig } from "./helpers";

function configOf(overrides: Record<string, unknown> = {}) {
  const parsed = parseConfig(
    baseConfig({
      questions: [
        { q: "1", choices: ["あ", "い"], answer: 1 },
        { q: "2", choices: ["あ", "い"], answer: 1 },
        { q: "3", choices: ["あ", "い"], answer: 1, points: 2 },
      ],
      ...overrides,
    }),
  );
  if (!parsed.ok) throw new Error(parsed.errors.join());
  return parsed.config;
}

/**
 * `sheet`は参加者ID → 問題ごとの回答（`o`正解・`x`不正解・`-`未回答）。
 * IDの1文字目をチームコードにする
 */
function score(sheet: Record<string, string>, options: Partial<ScoringInput> = {}) {
  const config = options.config ?? configOf();
  return computeStandings({
    config,
    questions: config.questions,
    revealed: [1, 2, 3],
    participants: Object.keys(sheet).map((id) => ({
      id,
      nickname: id,
      teamCode: config.mode === "team" ? id[0]! : null,
    })),
    answers: Object.entries(sheet).flatMap(([participantId, marks]) =>
      [...marks].flatMap((mark, index) =>
        mark === "-" ? [] : [{ participantId, question: index + 1, choice: mark === "o" ? 1 : 2 }],
      ),
    ),
    ...options,
  });
}

const ranks = (standings: ReturnType<typeof score>) =>
  standings.individuals.map(({ participantId, rank, score }) => [participantId, rank, score]);

describe("個人の集計", () => {
  it("正解した問題の点数を合計し、同点は同じ順位にする", () => {
    // d は2点問題だけ正解、e は全部未回答
    const standings = score({ a: "ooo", b: "oox", c: "xxo", d: "--o", e: "---" });
    expect(ranks(standings)).toEqual([
      ["a", 1, 4],
      ["b", 2, 2],
      ["c", 2, 2],
      ["d", 2, 2],
      ["e", 5, 0],
    ]);
    expect(standings.individuals[1]).toMatchObject({ correct: 2, teamName: null });
  });

  it("発表していない問題は数えない。1問も発表していなければ順位を出さない", () => {
    expect(ranks(score({ a: "ooo", b: "xxx" }, { revealed: [1] }))).toEqual([
      ["a", 1, 1],
      ["b", 2, 0],
    ]);
    expect(score({ a: "ooo" }, { revealed: [] })).toEqual({
      individuals: [],
      teams: [],
      ties: [],
      tiebreaks: [],
    });
  });

  it("同点決勝が必要な組は`upToRank`位まで", () => {
    const sheet = { a: "ooo", b: "ooo", c: "oox", d: "oox", e: "oox", f: "xxx", g: "xxx" };
    expect(score(sheet).ties).toEqual([
      { rank: 1, ids: ["a", "b"] },
      { rank: 3, ids: ["c", "d", "e"] },
    ]);
    const first = configOf({ tiebreak: { type: "numeric", upToRank: 2 } });
    expect(score(sheet, { config: first }).ties.map((tie) => tie.rank)).toEqual([1]);
    expect(score(sheet, { config: configOf({ tiebreak: { type: "none" } }) }).ties).toEqual([]);
  });
});

describe("同点決勝", () => {
  const sheet = { a: "ooo", b: "ooo", c: "oox", d: "oox", e: "oox" };
  const targets = ["a", "b", "c", "d", "e"];

  it("組の中を正解に近い順にし、差が同じなら同じ順位、未回答は最後", () => {
    const standings = score(sheet, {
      tiebreaks: [
        {
          targets,
          answer: 333,
          guesses: new Map([
            ["a", 350],
            ["b", 330],
            // c と d は、上下に同じだけ外れている
            ["c", 300],
            ["d", 366],
          ]),
        },
      ],
    });
    expect(standings.individuals.map((e) => [e.participantId, e.rank])).toEqual([
      ["b", 1],
      ["a", 2],
      ["c", 3],
      ["d", 3],
      ["e", 5],
    ]);
    expect(standings.ties).toEqual([{ rank: 3, ids: ["c", "d"] }]);
    expect(standings.tiebreaks[0]!.map((group) => [group.rank, group.entries.length])).toEqual([
      [1, 2],
      [3, 3],
    ]);
  });

  it("小数の誤差で、同じ差が別の順位にならない", () => {
    const standings = score(
      { a: "ooo", b: "ooo" },
      {
        tiebreaks: [
          {
            targets: ["a", "b"],
            answer: 100000.2,
            guesses: new Map([
              ["a", 100000.1],
              ["b", 100000.3],
            ]),
          },
        ],
      },
    );
    expect(standings.individuals.map((e) => e.rank)).toEqual([1, 1]);
  });

  it("次の数値予想問題は、残った同点だけを分ける。出されていない人がいる組は分けない", () => {
    const first = { targets, answer: 10, guesses: new Map([["a", 10], ["b", 11]]) };
    const second = { targets: ["c", "d", "e"], answer: 5, guesses: new Map([["e", 5]]) };
    expect(ranks(score(sheet, { tiebreaks: [first, second] })).map(([id, rank]) => [id, rank])).toEqual(
      [["a", 1], ["b", 2], ["e", 3], ["c", 4], ["d", 4]],
    );
    const late = score({ ...sheet, f: "ooo" }, { tiebreaks: [first] });
    expect(late.individuals.slice(0, 3).map((e) => e.rank)).toEqual([1, 1, 1]);
  });
});

describe("チームの集計", () => {
  const teams = ["r", "b", "g"].map((code) => ({ code, name: `${code}組`, color: "#000000" }));
  const team = (teamScoring: "average" | "sum" | "shared") =>
    configOf({ mode: "team", teams, teamScoring });
  // r: 4点と0点（途中参加で1問目は出ていない）。r3 は登録だけ。b: 2点が1人。g: 誰もいない
  const sheet = { r1: "ooo", r2: "-xx", r3: "---", b1: "--o" };

  it("平均は、1問でも回答した人で割る", () => {
    expect(score(sheet, { config: team("average") }).teams).toEqual([
      { code: "r", rank: 1, name: "r組", color: "#000000", score: 2, members: 2, correct: 0 },
      { code: "b", rank: 1, name: "b組", color: "#000000", score: 2, members: 1, correct: 0 },
      { code: "g", rank: 3, name: "g組", color: "#000000", score: 0, members: 0, correct: 0 },
    ]);
  });

  it("合計", () => {
    expect(
      score(sheet, { config: team("sum") }).teams.map((t) => [t.name, t.rank, t.score]),
    ).toEqual([
      ["r組", 1, 4],
      ["b組", 2, 2],
      ["g組", 3, 0],
    ]);
  });

  it("1チーム1回答は、チームの回答（押した人の行）で採点し、個人の順位を出さない", () => {
    // 受付で1問1チーム1行になっている。r: 1問目をr1、2・3問目をr2が答えた。b: 3問目だけ
    const shared = { r1: "o--", r2: "-xo", r3: "---", b1: "--o", b2: "---" };
    const standings = score(shared, { config: team("shared") });
    expect(standings.teams).toEqual([
      { code: "r", rank: 1, name: "r組", color: "#000000", score: 3, members: 3, correct: 2 },
      { code: "b", rank: 2, name: "b組", color: "#000000", score: 2, members: 2, correct: 1 },
      { code: "g", rank: 3, name: "g組", color: "#000000", score: 0, members: 0, correct: 0 },
    ]);
    expect(standings.individuals).toEqual([]);
    expect(standings.ties).toEqual([]);
  });
});

describe("チームの同点決勝", () => {
  const teams = ["r", "b", "g"].map((code) => ({ code, name: `${code}組`, color: "#000000" }));
  const team = (teamScoring: "average" | "sum" | "shared") =>
    configOf({ mode: "team", teams, teamScoring });
  // r・b が平均2点で1位に並ぶ。個人も r1・b1 などが同点
  const sheet = { r1: "oox", r2: "oox", b1: "oox", g1: "xxx" };

  it("チームの同点だけを組にし、個人の同点は分けない", () => {
    const standings = score(sheet, { config: team("average") });
    expect(standings.ties).toEqual([{ rank: 1, ids: ["r", "b"] }]);
    expect(standings.individuals.map((e) => e.rank)).toEqual([1, 1, 1, 4]);
  });

  it("予想はチームで1つ。近いチームが上になり、送った人を結果に残す", () => {
    const split = score(sheet, {
      config: team("average"),
      tiebreaks: [{ targets: ["r", "b"], answer: 333, guesses: new Map([["r2", 350], ["b1", 330]]) }],
    });
    expect(split.teams.map((t) => [t.code, t.rank])).toEqual([["b", 1], ["r", 2], ["g", 3]]);
    expect(split.ties).toEqual([]);
    expect(split.tiebreaks[0]).toEqual([
      {
        rank: 1,
        entries: [
          { id: "b", rank: 1, value: 330, by: "b1" },
          { id: "r", rank: 2, value: 350, by: "r2" },
        ],
      },
    ]);
    // 個人の順位には反映しない
    expect(split.individuals.map((e) => e.rank)).toEqual([1, 1, 1, 4]);
  });

  it("未回答のチームは回答したチームの下。出されていないチームがいる組は分けない", () => {
    const unanswered = score(sheet, {
      config: team("average"),
      tiebreaks: [{ targets: ["r", "b"], answer: 10, guesses: new Map([["b1", 100]]) }],
    });
    expect(unanswered.teams.map((t) => [t.code, t.rank])).toEqual([["b", 1], ["r", 2], ["g", 3]]);

    const notAsked = score(sheet, {
      config: team("average"),
      tiebreaks: [{ targets: ["r"], answer: 10, guesses: new Map([["r1", 10]]) }],
    });
    expect(notAsked.teams.map((t) => t.rank)).toEqual([1, 1, 3]);
    expect(notAsked.tiebreaks[0]).toEqual([]);
  });

  it("1チーム1回答でも、チームの同点を分ける", () => {
    // r と b がどちらも1問目だけ正解（1チーム1行）
    const shared = { r1: "o--", b1: "o--", g1: "x--" };
    const ties = score(shared, { config: team("shared") });
    expect(ties.ties).toEqual([{ rank: 1, ids: ["r", "b"] }]);
    expect(ties.individuals).toEqual([]);
    const split = score(shared, {
      config: team("shared"),
      tiebreaks: [{ targets: ["r", "b"], answer: 5, guesses: new Map([["r1", 5], ["b1", 4]]) }],
    });
    expect(split.teams.map((t) => [t.code, t.rank])).toEqual([["r", 1], ["b", 2], ["g", 3]]);
  });

  it("`upToRank`位より下の同点は組にしない", () => {
    const low = { r1: "ooo", b1: "xxx", g1: "xxx" };
    expect(score(low, { config: configOf({ mode: "team", teams, tiebreak: { type: "numeric", upToRank: 1 } }) }).ties).toEqual([]);
    expect(score(low, { config: team("average") }).ties).toEqual([{ rank: 2, ids: ["b", "g"] }]);
  });
});
