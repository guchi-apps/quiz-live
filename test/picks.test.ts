import { describe, expect, it } from "vitest";
import { pushOrder, removeChoice, setPickKind, toggleCorrect, newQuestion } from "../src/client/admin/editor-model";
import { questionsFromCsv, questionsToCsv } from "../src/client/admin/questions-csv";
import { momentsBetween, type Scene } from "../src/client/common/sound-model";
import { pickView, togglePick } from "../src/client/player/model";
import { comboSlots, pickLabel } from "../src/client/screen/logic";
import { parseConfig } from "../src/shared/config";
import {
  choiceCounts,
  comboCounts,
  decodePicks,
  encodePicks,
  exactCount,
  formatCode,
  nextOrderShown,
  normalizeCode,
  orderSteps,
  requiredPicks,
} from "../src/shared/picks";

const choices = ["あ", "い", "う", "え"];
const multi = { choices, type: "multi" as const, answer: 13 };
const hidden = { ...multi, hideCount: true as const };
const order = { choices, type: "order" as const, answer: 2431 };

describe("回答の番号", () => {
  it("番号の並びと数字を行き来できる", () => {
    expect(encodePicks([2, 4, 3, 1])).toBe(2431);
    expect(decodePicks(2431)).toEqual([2, 4, 3, 1]);
    expect(decodePicks(0)).toEqual([]);
  });

  it("答え方に合わない回答は受け付けない", () => {
    // 1択は1つだけ
    expect(normalizeCode({ choices, answer: 1 }, 3)).toBe(3);
    expect(normalizeCode({ choices, answer: 1 }, 5)).toBeNull();
    expect(normalizeCode({ choices, answer: 1 }, 13)).toBeNull();
    // 複数は小さい順に並べ直す。数を伝える問題は正解と同じ数だけ
    expect(normalizeCode(multi, 31)).toBe(13);
    expect(normalizeCode(multi, 1)).toBeNull();
    expect(normalizeCode(multi, 123)).toBeNull();
    expect(normalizeCode(multi, 11)).toBeNull();
    expect(normalizeCode(hidden, 1)).toBe(1);
    expect(normalizeCode(hidden, 4321)).toBe(1234);
    // 順番は全部を、重ならずに並べる
    expect(normalizeCode(order, 1234)).toBe(1234);
    expect(normalizeCode(order, 123)).toBeNull();
    expect(normalizeCode(order, 1123)).toBeNull();
    expect(normalizeCode(order, 1235)).toBeNull();
  });

  it("参加者が選ぶ数", () => {
    expect(requiredPicks(multi)).toBe(2);
    expect(requiredPicks(hidden)).toBeNull();
    expect(requiredPicks(order)).toBe(4);
  });

  it("人が読む形にする", () => {
    expect(formatCode("multi", 13)).toBe("1・3");
    expect(formatCode("order", 2431)).toBe("2→4→3→1");
    expect(formatCode("order", 2431, ["A", "B", "C", "D"])).toBe("B→D→C→A");
  });
});

describe("集計", () => {
  it("複数は選んだ人数、順番は1番目からその位置まで順番通りの人数を数える", () => {
    expect(choiceCounts(multi, [13, 12, 34])).toEqual([2, 1, 2, 1]);
    // 順番選択は、1番目からその位置まで順番通りの人数。1234は1番目が違うので、後ろが合っていても数えない
    expect(choiceCounts(order, [2431, 2413, 1234])).toEqual([1, 2, 1, 2]);
    expect(choiceCounts({ choices, answer: 2 }, [2, 2, 4])).toEqual([0, 2, 0, 1]);
  });

  it("組み合わせごとの人数は多い順、同じなら番号の小さい順", () => {
    expect(comboCounts([24, 13, 13, 12, 24, 34])).toEqual([
      { code: 13, count: 2 },
      { code: 24, count: 2 },
      { code: 12, count: 1 },
      { code: 34, count: 1 },
    ]);
    expect(exactCount(multi, [13, 13, 12])).toBe(2);
  });

  it("順番の正解は1つずつ出し、最後の2つは同時に出す", () => {
    expect([0, 1, 2].map((shown) => nextOrderShown(shown, 4))).toEqual([1, 2, 4]);
    expect([0, 1].map((shown) => nextOrderShown(shown, 3))).toEqual([1, 3]);
    expect(orderSteps(4)).toBe(3);
    expect(orderSteps(3)).toBe(2);
  });
});

describe("問題の設定", () => {
  const parse = (question: Record<string, unknown>) =>
    parseConfig({ title: "大会", questions: [{ q: "問題", ...question }] });

  it("複数・順番の正解は、配列でも番号を並べた数字でも書ける", () => {
    const multiConfig = parse({ choices, type: "multi", answer: [3, 1] });
    expect(multiConfig.ok && multiConfig.config.questions[0]).toMatchObject({ type: "multi", answer: 13 });
    const orderConfig = parse({ choices, type: "order", answer: 2431 });
    expect(orderConfig.ok && orderConfig.config.questions[0]).toMatchObject({ type: "order", answer: 2431 });
    const hiddenConfig = parse({ choices, type: "multi", hideCount: true, answer: [1, 2, 3] });
    expect(hiddenConfig.ok && hiddenConfig.config.questions[0]).toMatchObject({ hideCount: true, answer: 123 });
  });

  it("正解の数・順番の抜けと、選択肢の不足を断る", () => {
    expect(parse({ choices, type: "multi", answer: [1] }).ok).toBe(false);
    expect(parse({ choices, type: "multi", answer: 0 }).ok).toBe(false);
    expect(parse({ choices, type: "order", answer: [2, 4, 3] }).ok).toBe(false);
    expect(parse({ choices, type: "order", answer: [2, 4, 3, 3] }).ok).toBe(false);
    expect(parse({ choices: ["あ", "い"], type: "multi", answer: [1, 2] }).ok).toBe(false);
    expect(parse({ choices, type: "single", answer: 1 }).ok).toBe(false);
    expect(parse({ choices, type: "multi", hideCount: "yes", answer: [1, 2] }).ok).toBe(false);
  });

  it("1択の問題は今までと同じ形のまま", () => {
    const result = parse({ choices, answer: 2, hideCount: true });
    expect(result.ok && result.config.questions[0]).not.toHaveProperty("type");
    expect(result.ok && result.config.questions[0]).not.toHaveProperty("hideCount");
  });
});

describe("参加者の選び方", () => {
  it("複数選択は押して選び、もう一度で外す。数が決まっていればそれより多くは選べない", () => {
    const rule = { kind: "multi" as const, count: 2 };
    let picks = togglePick(rule, [], 3);
    picks = togglePick(rule, picks, 1);
    expect(picks).toEqual([3, 1]);
    expect(togglePick(rule, picks, 2)).toEqual([3, 1]);
    expect(togglePick(rule, picks, 3)).toEqual([1]);
    expect(pickView(rule, picks, 4)).toEqual({ complete: true, remaining: 0, code: 13 });
    expect(pickView(rule, [1], 4)).toMatchObject({ complete: false, remaining: 1 });
    // 数を伏せる問題は1つ以上で送れる
    const free = { kind: "multi" as const, count: null };
    expect(togglePick(free, [1, 2, 3], 4)).toEqual([1, 2, 3, 4]);
    expect(pickView(free, [], 4).complete).toBe(false);
    expect(pickView(free, [4], 4)).toEqual({ complete: true, remaining: null, code: 4 });
  });

  it("順番選択は押した順に並べ、どれを押し直しても外せて後ろが繰り上がる", () => {
    const rule = { kind: "order" as const };
    let picks = togglePick(rule, [], 2);
    picks = togglePick(rule, picks, 4);
    expect(togglePick(rule, picks, 2)).toEqual([4]);
    expect(togglePick(rule, picks, 4)).toEqual([2]);
    picks = togglePick(rule, togglePick(rule, picks, 3), 1);
    expect(pickView(rule, picks, 4)).toEqual({ complete: true, remaining: 0, code: 2431 });
  });
});

describe("スクリーンの組み合わせの板", () => {
  const combos = [
    { code: 12, count: 50 },
    { code: 13, count: 40 },
    { code: 14, count: 30 },
    { code: 23, count: 20 },
    { code: 24, count: 10 },
    { code: 34, count: 5 },
  ];

  it("上位5つと「その他」。正解が上位外なら、強調した後は「その他」の代わりに正解を出す", () => {
    const reveal = { answer: 34, combos, others: { kinds: 2, count: 3 } };
    const before = comboSlots(reveal, false);
    expect(before.map((slot) => slot.kind)).toEqual(["combo", "combo", "combo", "combo", "combo", "others"]);
    expect(before[5]).toEqual({ kind: "others", kinds: 3, count: 8 });
    const after = comboSlots(reveal, true);
    expect(after[5]).toEqual({ kind: "combo", code: 34, count: 5, rank: null, right: true });
  });

  it("正解が上位にあれば、その行を強調する", () => {
    const slots = comboSlots({ answer: 13, combos: combos.slice(0, 5) }, true);
    expect(slots.filter((slot) => slot.kind === "combo" && slot.right)).toHaveLength(1);
    expect(slots).toHaveLength(5);
  });

  it("答え方の札", () => {
    expect(pickLabel({ kind: "multi", count: 2 })).toBe("複数選択・2つ選ぶ");
    expect(pickLabel({ kind: "multi", count: null })).toBe("複数選択");
    expect(pickLabel({ kind: "order" })).toBe("順番に選ぶ");
  });
});

describe("入力ページ", () => {
  it("答え方を切り替えると正解を選び直し、選択肢を3つ以上にする", () => {
    const question = { ...newQuestion(["〇", "×"]), answer: 1 };
    setPickKind(question, "multi");
    expect(question).toMatchObject({ type: "multi", answer: 0, choices: ["〇", "×", ""] });
    toggleCorrect(question, 2);
    toggleCorrect(question, 0);
    expect(question.answer).toBe(13);
    toggleCorrect(question, 2);
    expect(question.answer).toBe(1);
    setPickKind(question, "single");
    expect(question).not.toHaveProperty("type");
    expect(question.answer).toBe(0);
  });

  it("順番は押した順に付け、選択肢を消すと番号を詰める", () => {
    const question = newQuestion(["a", "b", "c", "d"]);
    setPickKind(question, "order");
    for (const at of [1, 3, 2, 0]) pushOrder(question, at);
    pushOrder(question, 1);
    expect(question.answer).toBe(2431);
    removeChoice(question, 2);
    expect(question.answer).toBe(231);
  });
});

describe("問題のCSV", () => {
  const draft = (more: Record<string, unknown>) => ({
    q: "問題",
    choices: ["あ", "い", "う", "え"],
    answer: 0,
    points: "1",
    seconds: "",
    note: "",
    ...more,
  });

  it("答え方と正解を書き出し、読み戻せる", () => {
    const questions = [
      draft({ type: "multi", answer: 13 }),
      draft({ type: "multi", hideCount: true, answer: 124 }),
      draft({ type: "order", answer: 2431 }),
      draft({ answer: 2 }),
    ];
    const csv = questionsToCsv({ questions, tiebreakQuestions: [] });
    expect(csv).toContain("複数(数を伏せる)");
    expect(csv).toContain('"2,4,3,1"');
    const result = questionsFromCsv(csv);
    expect(result.ok && result.questions).toEqual(questions);
  });

  it("正解は続けて書いても、別の区切りでもよい。知らない種類は断る", () => {
    const header = "種類,問題文,選択肢1,選択肢2,選択肢3,選択肢4,正解";
    const read = (row: string) => questionsFromCsv(`${header}\n${row}`);
    const answerOf = (row: string) => {
      const result = read(row);
      return result.ok ? result.questions[0]!.answer : null;
    };
    expect(answerOf("順番,問,a,b,c,d,2431")).toBe(2431);
    expect(answerOf("複数,問,a,b,c,d,1・3")).toBe(13);
    expect(answerOf("複数,問,a,b,c,d,1・5")).toBe(0);
    expect(read("並べる,問,a,b,c,d,1").ok).toBe(false);
  });
});

describe("順番選択の効果音", () => {
  const scene = (more: Partial<Scene>): Scene => ({
    phase: "reveal",
    round: 3,
    tiebreak: false,
    seconds: null,
    standby: null,
    highlightInMs: null,
    ...more,
  });

  it("位置を出すたびに順番の正解の音を鳴らす。全部を出したときは強調の音だけ", () => {
    const kinds = (previous: Scene, next: Scene) => momentsBetween(previous, next).map((moment) => moment.kind);
    expect(kinds(scene({ orderShown: 0 }), scene({ orderShown: 1 }))).toEqual(["orderAnswer"]);
    expect(kinds(scene({ orderShown: 1 }), scene({ orderShown: 1 }))).toEqual([]);
    expect(kinds(scene({ orderShown: 2 }), scene({ orderShown: 4, highlightInMs: 0 }))).toEqual(["orderAnswer"]);
  });
});
