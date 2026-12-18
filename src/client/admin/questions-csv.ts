/** 問題（通常・同点決勝）とCSVの変換。テストできるようにDOMに触れない。 */
import { IMAGE_ID } from "../../shared/config.js";
import { parseCsv, toCsv, unescapeCell } from "../../shared/csv.js";
import { choiceSymbols } from "../common/choices.js";
import { decodePicks, encodePicks, pickKind } from "../../shared/picks.js";
import { MAX_QUESTIONS, type Draft, type DraftCut, type DraftQuestion, type DraftTiebreak } from "./editor-model.js";

const MAX_TIEBREAKS = 20;
const CHOICE_COLUMNS = ["選択肢1", "選択肢2", "選択肢3", "選択肢4"];
const HEADER = ["種類", "問題文", ...CHOICE_COLUMNS, "正解", "点数", "制限時間(秒)", "解説", "単位", "区切り", "画像(編集しない)"];
/** Excelが数値に直さないように、画像IDの前に付ける */
const IMAGE_PREFIX = "img:";

export type Questions = Pick<Draft, "questions" | "tiebreakQuestions">;

export function questionsToCsv({ questions, tiebreakQuestions }: Questions): string {
  return toCsv([
    HEADER,
    ...questions.map((question) => [
      KIND_TEXT[pickKind(question) === "multi" && question.hideCount ? "hidden" : pickKind(question)],
      question.q,
      ...CHOICE_COLUMNS.map((_, index) => question.choices[index] ?? ""),
      // 複数・順番の正解は「1,3」「2,4,3,1」と書く
      pickKind(question) === "single" ? question.answer || "" : decodePicks(question.answer).join(","),
      question.points,
      question.seconds,
      question.note,
      "",
      cutText(question.cut),
      question.images ? IMAGE_PREFIX + question.images.map((id) => id ?? "").join(";") : "",
    ]),
    ...tiebreakQuestions.map((question) => [
      "数値",
      question.q,
      ...CHOICE_COLUMNS.map(() => ""),
      question.answer,
      "",
      question.seconds,
      "",
      question.unit,
      "",
      "",
    ]),
  ]);
}

/** 「種類」の列（#248）。通常の問題は答え方で書き分ける */
const KIND_TEXT = { single: "選択", multi: "複数", hidden: "複数(数を伏せる)", order: "順番" } as const;

/** 「種類」の列を答え方にする。読めなければ`null` */
function pickOf(text: string): Pick<DraftQuestion, "type" | "hideCount"> | null {
  switch (text.normalize("NFKC").replace(/\s/g, "")) {
    case "":
    case "選択":
      return {};
    case "複数":
      return { type: "multi" };
    case "複数(数を伏せる)":
      return { type: "multi", hideCount: true };
    case "順番":
      return { type: "order" };
    default:
      return null;
  }
}

/**
 * 複数・順番の正解。「1,3」「2・4・3・1」のように区切っても、「13」「2431」と続けて書いてもよい。
 * 選択肢に無い番号や重なりがあれば0（未選択）。数の誤りは入力ページの検査に任せる
 */
function pickedNumbers(text: string, count: number): number {
  const parts = text.normalize("NFKC").trim().split(/[^0-9]+/).filter(Boolean);
  const digits = parts.length === 1 ? parts[0]!.split("") : parts;
  const picks = digits.map(Number);
  if (picks.length === 0 || new Set(picks).size !== picks.length) return 0;
  if (picks.some((pick) => !Number.isInteger(pick) || pick < 1 || pick > count)) return 0;
  return encodePicks(picks);
}

/** 「区切り」の列。この問題の後でセクションを区切る（足切り）ときに書く */
function cutText(cut: DraftCut | undefined): string {
  if (!cut) return "";
  if (cut.type === "live") return "当日";
  return cut.type === "points" ? `${cut.value}点以上` : `下位${cut.value}%`;
}

/** `cutText`の逆。空欄は区切らない（`null`）。読めなければ`undefined` */
function cutOf(text: string): DraftCut | null | undefined {
  const value = text.normalize("NFKC").replace(/\s/g, "");
  if (value === "") return null;
  if (value === "当日") return { type: "live", value: "" };
  const points = /^(\d+)点以上$/.exec(value);
  if (points) return { type: "points", value: points[1]! };
  const percent = /^下位(\d+)%$/.exec(value);
  if (percent) return { type: "percent", value: percent[1]! };
  return undefined;
}

/**
 * ファイルの中身を文字にする。Excelの「CSV（コンマ区切り）」はShift_JIS、
 * 「CSV UTF-8」はUTF-8なので、UTF-8として読めなければShift_JISとみなす。
 */
export function decodeCsv(bytes: Uint8Array): string {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes);
  } catch {
    return new TextDecoder("shift_jis").decode(bytes);
  }
}

/** 列の名前は、全角・半角の違いと空白を無視して比べる */
const columnName = (text: string) => text.normalize("NFKC").replace(/\s/g, "");

const markOf = (text: string): string | null => {
  const { symbols, marksOnly } = choiceSymbols([text]);
  return marksOnly ? symbols[0]! : null;
};

const isLatinX = (text: string) => /^x$/i.test(text.normalize("NFKC").trim());

/** `3,776`のように桁区切りで保存された数値を戻す */
const plainNumber = (text: string) =>
  /^-?\d{1,3}(,\d{3})+(\.\d+)?$/.test(text.trim()) ? text.trim().replaceAll(",", "") : text.trim();

/** 正解の番号。番号のほか、〇×でも書ける。決められなければ0（未選択） */
function answerNumber(text: string, choices: string[]): number {
  const value = text.normalize("NFKC").trim();
  const number = Number(value);
  if (Number.isInteger(number)) return number >= 1 && number <= choices.length ? number : 0;
  const mark = isLatinX(value) ? "×" : markOf(value);
  return mark ? choices.findIndex((choice) => markOf(choice) === mark) + 1 : 0;
}

function choiceQuestion(
  cell: (name: string) => string,
  images: (string | null)[],
  pick: Pick<DraftQuestion, "type" | "hideCount">,
): DraftQuestion {
  let choices = CHOICE_COLUMNS.map((name) => (cell(name).trim() ? cell(name) : ""));
  // 後ろの空欄は選択肢に数えない（画像だけの選択肢は残す）
  let count = choices.length;
  while (count > 2 && !choices[count - 1] && !images[count - 1]) count -= 1;
  choices = choices.slice(0, count);
  // 〇の相手の半角xは×とみなす
  if (choices.length === 2 && choices.some((choice) => markOf(choice) === "〇")) {
    choices = choices.map((choice) => (isLatinX(choice) ? "×" : choice));
  }
  const kept = choices.map((_, index) => images[index] ?? null);
  return {
    q: cell("問題文"),
    choices,
    ...(kept.some(Boolean) ? { images: kept } : {}),
    ...pick,
    answer: pick.type ? pickedNumbers(cell("正解"), choices.length) : answerNumber(cell("正解"), choices),
    points: cell("点数").trim(),
    seconds: cell("制限時間(秒)").trim(),
    note: cell("解説"),
  };
}

export type CsvResult = ({ ok: true } & Questions) | { ok: false; error: string };

/**
 * CSVを下書きの問題にする。表として読めないものはここで断り、
 * 値の誤り（正解が無い・文字が長いなど）は入力ページの検査に任せる。
 */
export function questionsFromCsv(text: string): CsvResult {
  const fail = (error: string): CsvResult => ({ ok: false, error });
  // .xlsxはZIPなので`PK`で始まる
  if (text.startsWith("PK")) return fail("Excelブック（.xlsx）は読み込めません。CSV形式で保存してください");

  const [header = [], ...rows] = parseCsv(text);
  const columns = header.map(columnName);
  const missing = ["問題文", "選択肢1", "選択肢2", "正解"].filter((name) => !columns.includes(name));
  if (missing.length > 0) {
    return fail(`1行目に列「${missing.join("」「")}」がありません。書き出したCSVの1行目は残してください`);
  }

  const questions: DraftQuestion[] = [];
  const tiebreakQuestions: DraftTiebreak[] = [];
  for (const [index, row] of rows.entries()) {
    const cell = (name: string) => {
      const at = columns.findIndex((column) => column === name || column.startsWith(`${name}(`));
      return unescapeCell(row[at] ?? "");
    };
    const image = cell("画像").trim();
    // 種類と点数だけの行は、空の行とみなす
    if ([...CHOICE_COLUMNS, "問題文", "正解", "解説", "単位"].every((name) => !cell(name).trim()) && !image) continue;

    const line = `${index + 2}行目`;
    const kind = cell("種類").trim();
    if (kind === "数値") {
      tiebreakQuestions.push({
        q: cell("問題文"),
        answer: plainNumber(cell("正解")),
        unit: cell("単位"),
        seconds: cell("制限時間(秒)").trim(),
      });
      continue;
    }
    const pick = pickOf(kind);
    if (!pick) return fail(`${line}: 「種類」は「選択」「複数」「複数(数を伏せる)」「順番」「数値」のどれかにしてください`);

    const ids = image ? image.slice(IMAGE_PREFIX.length).split(";") : [];
    if (image && (!image.startsWith(IMAGE_PREFIX) || ids.length > 4 || !ids.every((id) => id === "" || IMAGE_ID.test(id)))) {
      return fail(`${line}: 「画像」の列が壊れています。書き出した値に戻すか、空欄にしてください`);
    }
    const cut = cutOf(cell("区切り"));
    if (cut === undefined) return fail(`${line}: 「区切り」は「当日」「3点以上」「下位30%」のように書くか、空欄にしてください`);
    questions.push({ ...choiceQuestion(cell, ids.map((id) => id || null), pick), ...(cut ? { cut } : {}) });
  }

  if (questions.length === 0) return fail("通常の問題が1問もありません");
  if (questions.length > MAX_QUESTIONS) return fail(`問題は${MAX_QUESTIONS}問までです（${questions.length}問あります）`);
  if (tiebreakQuestions.length > MAX_TIEBREAKS) {
    return fail(`同点決勝の問題は${MAX_TIEBREAKS}問までです（${tiebreakQuestions.length}問あります）`);
  }
  return { ok: true, questions, tiebreakQuestions };
}
