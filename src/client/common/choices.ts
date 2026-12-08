/**
 * 選択肢の記号。スマホを見なくてもスクリーンの記号で答えられるように、画面どうしで揃える。
 * 色は選択肢の番号で決める（1: 赤、2: 青、3: 黄、4: 緑）。
 */
const LETTERS = ["A", "B", "C", "D"];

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
  // 画像のある問題は、〇×の文字でもA〜Dにして、文字を画像の下に出す
  const marksOnly = !images?.some(Boolean) && marks.every((mark) => mark !== undefined);
  return {
    symbols: marksOnly ? (marks as string[]) : choices.map((_, index) => LETTERS[index]!),
    marksOnly,
  };
}
