import { describe, expect, it } from "vitest";
import {
  cutAction,
  cutFormFor,
  scoreDistribution,
  stepCut,
  withCutType,
} from "../src/client/admin/model";
import { draftOf, toInput } from "../src/client/admin/editor-model";
import { questionsFromCsv, questionsToCsv } from "../src/client/admin/questions-csv";
import { answerView, screenOf } from "../src/client/player/model";
import { cutCondition } from "../src/client/screen/logic";
import { computeStandings } from "../src/server/scoring";
import { parseConfig } from "../src/shared/config";
import { cutCounts, passingScore } from "../src/shared/cut";
import type { AdminState, PlayerState, ScreenState } from "../src/shared/protocol";
import { answer, command, config, run, state, stubOf, upload } from "./helpers";

describe("足切りの条件", () => {
  const scores = [0, 1, 2, 2, 3, 3, 3, 4, 5, 5];

  it("点数は、その点以上が通過する", () => {
    expect(cutCounts(scores, { type: "points", value: 3 })).toEqual({ minScore: 3, survivors: 6, eliminated: 4 });
    expect(cutCounts(scores, { type: "points", value: 6 }).survivors).toBe(0);
  });

  it("割合は、境の点と同点の人を落とさない", () => {
    expect(cutCounts(scores, { type: "percent", value: 20 })).toEqual({ minScore: 2, survivors: 8, eliminated: 2 });
    // 下から3人目と4人目が同点なので、落ちるのは2人
    expect(cutCounts(scores, { type: "percent", value: 30 }).eliminated).toBe(2);
    expect(cutCounts([2, 2, 2], { type: "percent", value: 90 }).eliminated).toBe(0);
  });

  it("割合では、必ず1人は残る", () => {
    expect(cutCounts(scores, { type: "percent", value: 99 }).survivors).toBeGreaterThan(0);
    expect(passingScore([], { type: "percent", value: 50 })).toBe(0);
  });
});

describe("足切りの進行", () => {
  const questions = [
    { q: "1問目", choices: ["あ", "い"], answer: 1 },
    { q: "2問目", choices: ["あ", "い"], answer: 1, cut: { type: "points", value: 2 } },
    { q: "3問目", choices: ["あ", "い"], answer: 1 },
    { q: "4問目", choices: ["あ", "い"], answer: 1 },
  ];

  async function start(eventId: string) {
    expect((await upload(eventId, config({ questions, tiebreak: "none" }))).status).toBe(200);
    const add = (nickname: string) =>
      stubOf(eventId).addParticipant({ nickname, teamCode: null, recoveryHash: nickname });
    return { a: await add("あさ"), b: await add("ばん"), c: await add("ちか"), add };
  }

  let serial = 0;
  /** 次の問題を出し、`choices`のとおりに答えてから正解を発表する */
  async function play(eventId: string, choices: Record<string, number>) {
    await run(eventId, { type: "open" });
    const { question } = await state(eventId, "screen");
    for (const [id, choice] of Object.entries(choices)) {
      serial += 1;
      expect((await answer(eventId, id, `answer-${serial}-${eventId}`, question!.round, choice)).status).toBe("accepted");
    }
    await run(eventId, { type: "close" }, { type: "reveal" }, { type: "highlight" });
  }

  it("セクションの得点を司会に配り、発表すると脱落者は答えられない", async () => {
    const id = "cut-flow";
    const { a, b, c, add } = await start(id);
    await play(id, { [a]: 1, [b]: 1, [c]: 2 });
    await play(id, { [a]: 1, [b]: 2, [c]: 2 });

    const before = await state<AdminState>(id, "admin");
    expect(before.cutting).toMatchObject({ section: 1, from: 1, to: 2, max: 2, planned: { type: "points", value: 2 } });
    expect([...before.cutting!.scores].sort()).toEqual([0, 1, 2]);
    // 発表までは、参加者にもスクリーンにも出ない
    expect((await state<ScreenState>(id, "screen")).cut).toBeNull();
    expect((await state<PlayerState>(id, "player", c)).me?.eliminated).toBeUndefined();

    await run(id, { type: "cut", after: 2, rule: { type: "points", value: 1 } });
    const screen = await state<ScreenState>(id, "screen");
    expect(screen.phase).toBe("idle");
    expect(screen.cut).toEqual({
      section: 1, from: 1, to: 2, max: 2, rule: { type: "points", value: 1 }, minScore: 1, survivors: 2, eliminated: 1,
    });
    expect(screen.answerTargets).toBe(2);
    expect((await state<PlayerState>(id, "player", a)).me).toMatchObject({ eliminated: false, sectionScore: 2 });
    expect((await state<PlayerState>(id, "player", c)).me).toMatchObject({ eliminated: true, sectionScore: 0 });

    // 発表より後に登録した人も答えられない
    const late = await add("でい");
    expect((await state<PlayerState>(id, "player", late)).me).toMatchObject({ eliminated: true, sectionScore: null });

    await run(id, { type: "open" });
    const asking = await state<ScreenState>(id, "screen");
    expect(asking.cut).toBeNull();
    const round = asking.question!.round;
    expect((await answer(id, c, "cut-flow-out", round, 1)).status).toBe("ineligible");
    expect((await answer(id, late, "cut-flow-late", round, 1)).status).toBe("ineligible");
    expect((await answer(id, a, "cut-flow-in", round, 1)).status).toBe("accepted");
  });

  it("結果の印は他の操作で消え、もう一度映せる", async () => {
    const id = "cut-show";
    const { a, b, c } = await start(id);
    await play(id, { [a]: 1, [b]: 1, [c]: 2 });
    await run(id, { type: "cut", after: 1, rule: { type: "points", value: 1 } }, { type: "ranking" });
    expect((await state(id, "screen")).cut).toBeNull();
    await run(id, { type: "showCut" });
    expect((await state(id, "screen")).cut?.survivors).toBe(2);
    await run(id, { type: "resume" });
    expect(await state(id, "screen")).toMatchObject({ phase: "reveal", cut: null });
  });

  it("2回目は勝ち残った人だけが対象で、順位は後で落ちた人ほど上になる", async () => {
    const id = "cut-twice";
    const { a, b, c } = await start(id);
    await play(id, { [a]: 2, [b]: 1, [c]: 1 });
    await play(id, { [a]: 2, [b]: 1, [c]: 1 });
    await run(id, { type: "cut", after: 2, rule: { type: "points", value: 1 } });
    await play(id, { [b]: 2, [c]: 1 });
    const admin = await state<AdminState>(id, "admin");
    expect(admin.cutting).toMatchObject({ section: 2, from: 3, to: 3, planned: null });
    expect([...admin.cutting!.scores].sort()).toEqual([0, 1]);
    await run(id, { type: "cut", after: 3, rule: { type: "percent", value: 50 } });

    const { ranking } = await state<AdminState>(id, "admin");
    expect(ranking.entries.map(({ rank, nickname, eliminated }) => [rank, nickname, eliminated ?? false])).toEqual([
      [1, "ちか", false],
      [2, "ばん", true],
      [3, "あさ", true],
    ]);
    const csv = await stubOf(id).exportCsv("ranking");
    expect(csv).toMatchObject({ ok: true });
    const text = (csv as { csv: string }).csv;
    expect(text).toContain("脱落");
    expect(text).toContain("第1セクション");
    expect(text).toContain("第2セクション");
  });

  it("総得点が高くても、脱落した人は勝ち残った人の下になる", async () => {
    const id = "cut-rank";
    const { a, b, c } = await start(id);
    await play(id, { [a]: 1, [b]: 2, [c]: 2 });
    await run(id, { type: "cut", after: 1, rule: { type: "points", value: 0 } });
    await play(id, { [a]: 2, [b]: 1, [c]: 1 });
    await run(id, { type: "cut", after: 2, rule: { type: "points", value: 1 } });
    const { ranking } = await state<AdminState>(id, "admin");
    expect(ranking.entries.at(-1)).toMatchObject({ nickname: "あさ", score: 1, eliminated: true });
  });

  it("勝ち残る人がいない条件・古い画面からの押し直し・正解発表の前は断る", async () => {
    const id = "cut-refuse";
    const { a, b, c } = await start(id);
    await run(id, { type: "open" }, { type: "close" });
    expect((await command(id, { type: "cut", after: 1, rule: { type: "points", value: 0 } })).status).toBe(409);
    await run(id, { type: "reveal" }, { type: "highlight" });
    await play(id, { [a]: 1, [b]: 1, [c]: 2 });
    expect((await command(id, { type: "cut", after: 2, rule: { type: "points", value: 5 } })).status).toBe(409);
    expect((await command(id, { type: "cut", after: 1, rule: { type: "points", value: 1 } })).status).toBe(409);
    await run(id, { type: "cut", after: 2, rule: { type: "points", value: 1 } });
    expect((await command(id, { type: "cut", after: 2, rule: { type: "points", value: 1 } })).status).toBe(409);
  });

  it.each(["idle", "ranking"] as const)("正解を強調する前に%sへ移っても足切りできない", async (type) => {
    const id = `cut-manual-${type}`;
    expect((await upload(id, config({ questions, tiebreak: "none" }))).status).toBe(200);
    await stubOf(id).addParticipant({ nickname: "あさ", teamCode: null, recoveryHash: "a" });
    const cut = { type: "cut", after: 1, rule: { type: "points", value: 0 } } as const;
    await run(id, { type: "open" }, { type: "close" }, { type: "reveal" }, { type });
    expect((await state<AdminState>(id, "admin")).cutting).toBeNull();
    expect((await command(id, cut)).status).toBe(409);
    await run(id, { type: "resume" }, { type: "highlight" }, { type });
    expect((await command(id, cut)).status).toBe(200);
  });

  it("発表したセクションの問題は、取り消すまで出し直せない", async () => {
    const id = "cut-undo";
    const { a, b, c } = await start(id);
    await play(id, { [a]: 1, [b]: 1, [c]: 2 });
    await run(id, { type: "cut", after: 1, rule: { type: "points", value: 1 } });
    expect((await command(id, { type: "open", number: 1 })).status).toBe(409);
    expect((await command(id, { type: "uncut", section: 2 })).status).toBe(409);
    await run(id, { type: "uncut", section: 1 });
    expect((await state<PlayerState>(id, "player", c)).me?.eliminated).toBeUndefined();
    await run(id, { type: "open", number: 1 });
  });

  it("回答のリセットで脱落も消える", async () => {
    const id = "cut-reset";
    const { a, b, c } = await start(id);
    await play(id, { [a]: 1, [b]: 1, [c]: 2 });
    await run(id, { type: "cut", after: 1, rule: { type: "points", value: 1 } }, { type: "resetAnswers" });
    expect((await state<AdminState>(id, "admin")).lastCut).toBeNull();
  });

  it("チーム戦では足切りできない", async () => {
    const id = "cut-team";
    const teams = [
      { code: "red", name: "赤", color: "#ff0000" },
      { code: "blue", name: "青", color: "#0000ff" },
    ];
    expect((await upload(id, config({ mode: "team", teams }))).status).toBe(200);
    await stubOf(id).addParticipant({ nickname: "あさ", teamCode: "red", recoveryHash: "x" });
    await run(id, { type: "open" }, { type: "close" }, { type: "reveal" }, { type: "highlight" });
    expect((await state<AdminState>(id, "admin")).cutting).toBeNull();
    expect((await command(id, { type: "cut", after: 1, rule: { type: "points", value: 0 } })).status).toBe(409);
  });
});

describe("足切りと同点決勝", () => {
  const parsed = parseConfig(config());
  if (!parsed.ok) throw new Error(parsed.errors.join());
  const standings = (scores: Record<string, number>, minScore: number) =>
    computeStandings({
      config: parsed.config,
      questions: parsed.config.questions,
      revealed: [1],
      participants: Object.keys(scores).map((id) => ({ id, nickname: id, teamCode: null })),
      // 全員が正解して、総得点は同じ
      answers: Object.keys(scores).map((participantId) => ({ participantId, question: 1, choice: 3 })),
      cuts: [{ after: 1, rule: { type: "points", value: minScore }, minScore, scores }],
    });

  it("脱落した人どうしの同点は、同点決勝の対象にしない", () => {
    const result = standings({ a: 1, b: 0, c: 0 }, 1);
    expect(result.individuals.map(({ rank }) => rank)).toEqual([1, 2, 2]);
    expect(result.ties).toEqual([]);
  });

  it("勝ち残った人の同点は対象のままで、脱落した人は同じ組に入らない", () => {
    const result = standings({ a: 1, b: 1, c: 0 }, 1);
    expect(result.ties).toEqual([{ rank: 1, ids: ["a", "b"] }]);
  });
});

describe("足切りの設定", () => {
  const withCut = (cut: unknown, overrides: Record<string, unknown> = {}) =>
    parseConfig(config({ questions: [{ q: "a", choices: ["あ", "い"], answer: 1, cut }], ...overrides }));

  it("3種類の区切りを受け付け、範囲の外は断る", () => {
    for (const cut of [{ type: "live" }, { type: "points", value: 3 }, { type: "percent", value: 30 }]) {
      const result = withCut(cut);
      expect(result.ok && result.config.questions[0]!.cut).toEqual(cut);
    }
    expect(withCut({ type: "percent", value: 100 }).ok).toBe(false);
    expect(withCut({ type: "points" }).ok).toBe(false);
    expect(withCut({ type: "other" }).ok).toBe(false);
  });

  it("区切らない問題には項目を付けず、チーム戦では落とす", () => {
    const plain = parseConfig(config());
    expect(plain.ok && "cut" in plain.config.questions[0]!).toBe(false);
    const teams = [
      { code: "red", name: "赤", color: "#ff0000" },
      { code: "blue", name: "青", color: "#0000ff" },
    ];
    const team = withCut({ type: "live" }, { mode: "team", teams });
    expect(team.ok && "cut" in team.config.questions[0]!).toBe(false);
  });

  it("入力ページの下書きとの行き来で保たれる", () => {
    const parsed = withCut({ type: "percent", value: 30 });
    if (!parsed.ok) throw new Error(parsed.errors.join());
    const again = parseConfig(toInput(draftOf(parsed.config)));
    expect(again.ok && again.config.questions[0]!.cut).toEqual({ type: "percent", value: 30 });
  });

  it("CSVの書き出しと読み込みで保たれる", () => {
    const question = { q: "a", choices: ["あ", "い"], answer: 1, points: "1", seconds: "", note: "" };
    const questions = [
      { ...question, cut: { type: "live", value: "" } as const },
      { ...question, cut: { type: "points", value: "3" } as const },
      { ...question, cut: { type: "percent", value: "30" } as const },
      question,
    ];
    const result = questionsFromCsv(questionsToCsv({ questions, tiebreakQuestions: [] }).replace(/^﻿/, ""));
    expect(result.ok && result.questions.map((item) => item.cut)).toEqual(questions.map((item) => ("cut" in item ? item.cut : undefined)));
    const broken = questionsFromCsv("問題文,選択肢1,選択肢2,正解,区切り\na,あ,い,1,ここ");
    expect(!broken.ok && broken.error).toContain("区切り");
  });
});

describe("足切りの画面の判定", () => {
  const admin = (planned: unknown, phase = "reveal") =>
    ({
      phase,
      cutting: { section: 1, from: 1, to: 5, max: 5, scores: [0, 2, 3, 5], planned },
    }) as unknown as AdminState;

  it("設定で区切った問題では開いた状態で出し、設定の条件を入れておく", () => {
    expect(cutFormFor(admin({ type: "percent", value: 20 }), null)).toMatchObject({ open: true, rule: { type: "percent", value: 20 } });
    expect(cutFormFor(admin({ type: "live" }), null)).toMatchObject({ open: true, rule: { type: "points", value: 3 } });
    expect(cutFormFor(admin(null), null)?.open).toBe(false);
    expect(cutFormFor(admin(null, "idle"), null)).toBeNull();
  });

  it("同じ区切りの間は、司会が動かした条件を残す", () => {
    const state = admin({ type: "live" });
    const form = stepCut(cutFormFor(state, null)!, state.cutting!, 1);
    expect(cutFormFor(state, form)).toBe(form);
    expect(form.rule).toEqual({ type: "points", value: 4 });
    expect(withCutType(withCutType(form, "percent"), "points").rule).toEqual({ type: "points", value: 4 });
  });

  it("ボタンに結果の人数を出し、勝ち残る人がいなければ押せない", () => {
    const state = admin({ type: "points", value: 3 });
    const form = cutFormFor(state, null)!;
    expect(cutAction(state.cutting!, form)).toMatchObject({ sub: "3点以上の2人が通過します", disabled: false });
    expect(cutAction({ ...state.cutting!, scores: [0, 1] }, form).disabled).toBe(true);
    expect(scoreDistribution([3, 0, 3, 5])).toEqual([
      { score: 5, count: 1 },
      { score: 3, count: 2 },
      { score: 0, count: 1 },
    ]);
  });

  it("参加者画面は結果を出し、脱落した人はボタンを押せない", () => {
    const player = {
      phase: "idle",
      configured: true,
      mode: "individual",
      cut: { section: 1 },
      intro: null,
      me: { eliminated: true },
    } as unknown as PlayerState;
    const input = { hasIdentity: true, teamCode: null, recovering: false, showingCode: false };
    expect(screenOf({ ...input, state: player }).name).toBe("cut");
    expect(screenOf({ ...input, state: { ...player, cut: null } }).name).toBe("idle");
    const asking = { ...player, phase: "question", question: { round: 1 }, me: { eliminated: true, answer: null } } as unknown as PlayerState;
    expect(answerView(asking, null, null, 10_000).canAnswer).toBe(false);
  });

  it("スクリーンの通過の条件は、1点問題だけなら問題数で言う", () => {
    const view = { section: 1, from: 1, to: 5, max: 5, rule: { type: "points", value: 3 }, minScore: 3, survivors: 1, eliminated: 1 } as const;
    expect(cutCondition(view)).toBe("5問中 3点以上で通過");
    expect(cutCondition({ ...view, max: 7 })).toBe("7点満点中 3点以上で通過");
  });
});
