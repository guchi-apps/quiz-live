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

/** 複数選択・順番選択の答え方の案内（#259）。送信まで要ることを、回答する秒数の下に出す */
export function pickGuide(rule: PickRule): string {
  const choose =
    rule.kind === "order"
      ? "順番に選んで、最後に"
      : rule.count === null
        ? "正解をすべて選んで"
        : `${rule.count}つ選んで`;
  return `${choose}「回答を送信する」を押してください`;
}
