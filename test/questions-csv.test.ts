import { describe, expect, it } from "vitest";
import { emptyDraft, fromConfig, toInput } from "../src/client/admin/editor-model";
import { decodeCsv, questionsFromCsv, questionsToCsv } from "../src/client/admin/questions-csv";
import { parseConfig } from "../src/shared/config";
import sample from "../events/sample.json";

const HEADER = "種類,問題文,選択肢1,選択肢2,選択肢3,選択肢4,正解";

const read = (...rows: string[]) => {
  const result = questionsFromCsv([HEADER, ...rows].join("\r\n"));
  if (!result.ok) throw new Error(result.error);
  return result;
};

const errorOf = (text: string) => {
  const result = questionsFromCsv(text);
  return result.ok ? "" : result.error;
};

describe("問題のCSV", () => {
  it("書き出して読み込むと、同じ内容になる", () => {
    const parsed = parseConfig(sample);
    if (!parsed.ok) throw new Error(parsed.errors.join("\n"));
    const draft = fromConfig(parsed.config);
    const image = "0123456789abcdef0123456789abcdef";
    draft.questions.push({
      q: '@1+1 の答えは,"どれ"？\n（2行目）',
      choices: ["", "-2", "+3", "- はい"],
      images: [image, null, null, null],
      answer: 3,
      points: "2",
      seconds: "20",
      note: "=A",
    });
    draft.tiebreakQuestions.push({ q: "気温は何度？", answer: "-5", unit: "℃", seconds: "" });

    const result = questionsFromCsv(questionsToCsv(draft));
    expect(result).toEqual({ ok: true, questions: draft.questions, tiebreakQuestions: draft.tiebreakQuestions });
    expect(parseConfig(toInput(draft)).ok).toBe(true);
  });

  it("〇×は、記号の種類と正解の書き方を問わない", () => {
    const { questions } = read("選択,a,〇,×,,,×", ",b,○,x,,,x", "選択,c,◯,×,,,○", "選択,d,〇,×,,,２");
    expect(questions.map((question) => [question.choices, question.answer])).toEqual([
      [["〇", "×"], 2],
      [["○", "×"], 2],
      [["◯", "×"], 1],
      [["〇", "×"], 2],
    ]);
  });

  it("〇が相手でなければ、xは書き換えない", () => {
    expect(read("選択,a,x,y,,,1").questions[0]!.choices).toEqual(["x", "y"]);
  });

  it("選べない正解は未選択にして、入力ページの検査に任せる", () => {
    const { questions } = read("選択,a,甲,乙,,,3", "選択,b,甲,乙,,,", "選択,c,甲,乙,,,〇");
    expect(questions.map((question) => question.answer)).toEqual([0, 0, 0]);
  });

  it("空の行を飛ばし、桁区切りの数値を戻し、列の並びは問わない", () => {
    const { questions } = read("選択,a,甲,乙,,,1", "選択,,,,,,", ",,,,,,");
    expect(questions).toHaveLength(1);
    expect(read("選択,a,甲,乙,,,1", '数値,高さは？,,,,,"3,776"').tiebreakQuestions[0]!.answer).toBe("3776");
    const result = questionsFromCsv("正解,選択肢2,選択肢1,問題文\n2,乙,甲,a");
    expect(result.ok && result.questions[0]).toMatchObject({ q: "a", choices: ["甲", "乙"], answer: 2 });
  });

  it("空の下書きを書き出したものは、問題が無いと断る", () => {
    expect(errorOf(questionsToCsv(emptyDraft()))).toBe("通常の問題が1問もありません");
  });

  it("表として読めないものは断る", () => {
    expect(errorOf("PK\u0003\u0004")).toContain(".xlsx");
    expect(errorOf("a,b\n1,2")).toContain("1行目に列");
    expect(errorOf(`${HEADER}\nその他,a,甲,乙,,,1`)).toContain("2行目");
    expect(errorOf(`${HEADER},画像\n選択,a,甲,乙,,,1,abc`)).toContain("画像");
    expect(errorOf([HEADER, ...Array.from({ length: 201 }, () => "選択,a,甲,乙,,,1")].join("\n"))).toContain("200問まで");
  });

  it("UTF-8でなければShift_JISとして読む", () => {
    expect(decodeCsv(new TextEncoder().encode("〇×"))).toBe("〇×");
    // Shift_JISの「〇×」
    expect(decodeCsv(new Uint8Array([0x81, 0x5a, 0x81, 0x7e]))).toBe("〇×");
  });
});
