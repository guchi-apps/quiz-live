/**
 * 選択肢の記号。スマホを見なくてもスクリーンの記号で答えられるように、画面どうしで揃える。
 * 色は選択肢の番号で決める（1: 青、2: 赤、3: 緑、4: 黄）。
 */
import type { PickRule } from "../../shared/protocol.js";

const NUMBERS = ["1", "2", "3", "4"];

const MARKS: Record<string, string> = {
  "〇": "〇",
  "○": "〇",
  "◯": "〇",
  "⭕": "〇",
  "×": "×",
  "✕": "×",
  "✖": "×",
  "❌": "×",
};

export interface ChoiceSymbols {
  symbols: string[];
  /** 〇×の問題。選択肢の文章は記号と同じなので出さない */
  marksOnly: boolean;
}

export function choiceSymbols(choices: string[], images?: (string | null)[]): ChoiceSymbols {
  const marks = choices.map((choice) => MARKS[choice.trim()]);
  // 画像のある問題は、〇×の文字でも番号にして、文字を画像の下に出す
  const marksOnly = !images?.some(Boolean) && marks.every((mark) => mark !== undefined);
  return {
    symbols: marksOnly ? (marks as string[]) : choices.map((_, index) => NUMBERS[index]!),
    marksOnly,
  };
}

/** 複数選択・順番選択の答え方の案内（#259・#271）。`title`は何の問題か、`how`は送信までの押し方 */
export function pickGuide(rule: PickRule): { title: string; how: string } {
  const [title, press] =
    rule.kind === "order"
      ? ["順番を答える問題です", "正しい順にボタンを押して"]
      : rule.count === null
        ? ["正解をすべて選ぶ問題です", "当てはまるボタンをすべて押して"]
        : [`答えを${rule.count}つ選ぶ問題です`, `ボタンを${rule.count}つ押して`];
  return { title, how: `${press}、最後に「回答を送信する」を押してください` };
}
