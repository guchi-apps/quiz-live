/**
 * AIで問題の候補を作る（管理キーだけが使える）。
 * 候補は保存せずに返し、入力ページの下書きへ足してから人が確かめて保存する。
 */
import Anthropic from "@anthropic-ai/sdk";
import type {
  AiDifficulty,
  AiQuestion,
  AiQuestionsRequest,
  AiQuestionsResult,
  AiStyle,
} from "../shared/protocol";
import { usageEntries, type AiUsageEntry } from "./ai-usage";

export const AI_MAX_QUESTIONS = 10;
const MAX_THEME = 100;
/** 重ならないように伝える問題文の数と長さ（下書きは最大200問） */
const MAX_AVOID = 200;
const MAX_AVOID_TEXT = 100;

// 設定の検査（src/shared/config.ts）と同じ上限
const MAX_Q = 500;
const MAX_CHOICE = 100;
const MAX_NOTE = 500;

const MODEL = "claude-opus-5-6";
const MARKS = ["〇", "×"];

const DIFFICULTIES: Record<AiDifficulty, string> = {
  easy: "やさしい（子どもも含めて多くの人が答えられる）",
  normal: "ふつう（半分くらいの人が正解する）",
  hard: "むずかしい（詳しい人でないと迷う）",
};

const STYLES: Record<AiStyle, string> = {
  choice4: "すべて4択（choicesは4個）",
  marks: `すべて〇×問題（choicesは["〇","×"]のちょうど2個。正しい文なら1、誤りなら2）`,
  mixed: `4択と〇×問題を混ぜる（〇×はchoicesを["〇","×"]にする）`,
};

/** 本文の検査。形が違えば`null` */
export function parseAiRequest(body: unknown): AiQuestionsRequest | null {
  if (typeof body !== "object" || body === null) return null;
  const input = body as Record<string, unknown>;
  const theme = typeof input.theme === "string" ? input.theme.trim() : "";
  const count = input.count;
  if (theme === "" || theme.length > MAX_THEME) return null;
  if (typeof count !== "number" || !Number.isInteger(count) || count < 1 || count > AI_MAX_QUESTIONS) {
    return null;
  }
  if (!(typeof input.difficulty === "string" && input.difficulty in DIFFICULTIES)) return null;
  if (!(typeof input.style === "string" && input.style in STYLES)) return null;
  const avoid = Array.isArray(input.avoid)
    ? input.avoid
        .filter((item): item is string => typeof item === "string" && item.trim() !== "")
        .slice(0, MAX_AVOID)
        .map((item) => item.trim().slice(0, MAX_AVOID_TEXT))
    : [];
  return {
    theme,
    count,
    difficulty: input.difficulty as AiDifficulty,
    style: input.style as AiStyle,
    avoid,
  };
}

/** 構造化出力のスキーマ。形はAPI側で縛り、数や長さはこちらで確かめる */
const SCHEMA = {
  type: "object",
  properties: {
    questions: {
      type: "array",
      items: {
        type: "object",
        properties: {
          q: { type: "string" },
          choices: { type: "array", items: { type: "string" } },
          answer: { type: "integer" },
          note: { type: "string" },
        },
        required: ["q", "choices", "answer", "note"],
        additionalProperties: false,
      },
    },
  },
  required: ["questions"],
  additionalProperties: false,
};

const SYSTEM = [
  "あなたは、約200人が会場で参加する全員参加クイズ大会の問題作成者です。",
  "参加者はスマホで選択肢を選び、正解発表の後に解説がスクリーンに出ます。",
  "- 正解が1つに定まり、事実として確かなものだけを出す。自信のない事実・数値・最近の出来事は使わない",
  "- 問題文は日本語で、スクリーンで読みやすいよう80文字以内を目安にする",
  "- 選択肢は短く（20文字以内を目安）、紛らわしいが明らかに誤りのものを並べる。正解の位置は問題ごとにばらけさせる",
  "- answerは正解の選択肢の番号（1始まり）",
  "- noteは正解発表で出す一言の解説（60文字以内を目安）",
  "- 同じ内容の問題を出さない。指定された既存の問題とも重ねない",
].join("\n");

function prompt(input: AiQuestionsRequest): string {
  const lines = [
    `テーマ: ${input.theme}`,
    `問題数: ${input.count}問`,
    `難しさ: ${DIFFICULTIES[input.difficulty]}`,
    `形式: ${STYLES[input.style]}`,
  ];
  if (input.avoid && input.avoid.length > 0) {
    lines.push("", "既にある問題（これらと重ねない）:", ...input.avoid.map((item) => `- ${item}`));
  }
  return lines.join("\n");
}

const isMarks = (choices: string[]) =>
  choices.length === 2 && choices[0] === MARKS[0] && choices[1] === MARKS[1];

/**
 * AIの出力を問題の候補にする。形や長さが合わない問題は捨てる
 * （設定の保存で断られる候補を見せないように）。
 */
export function toAiQuestions(output: unknown, input: AiQuestionsRequest): AiQuestion[] {
  const list = (output as { questions?: unknown } | null)?.questions;
  if (!Array.isArray(list)) return [];
  const questions: AiQuestion[] = [];
  for (const item of list) {
    if (typeof item !== "object" || item === null) continue;
    const raw = item as Record<string, unknown>;
    const q = typeof raw.q === "string" ? raw.q.trim() : "";
    const choices = Array.isArray(raw.choices)
      ? raw.choices.map((choice) => (typeof choice === "string" ? choice.trim() : ""))
      : [];
    const answer = raw.answer;
    const note = typeof raw.note === "string" ? raw.note.trim().slice(0, MAX_NOTE) : "";
    if (q === "" || q.length > MAX_Q) continue;
    if (choices.length < 2 || choices.length > 4) continue;
    if (choices.some((choice) => choice === "" || choice.length > MAX_CHOICE)) continue;
    if (new Set(choices).size !== choices.length) continue;
    if (typeof answer !== "number" || !Number.isInteger(answer) || answer < 1 || answer > choices.length) {
      continue;
    }
    if (input.style === "marks" && !isMarks(choices)) continue;
    if (input.style === "choice4" && choices.length !== 4) continue;
    if (questions.some((question) => question.q === q)) continue;
    questions.push({ q, choices, answer, note: note || null });
    if (questions.length >= input.count) break;
  }
  return questions;
}

export interface GenerateOptions {
  /** テスト用。APIの代わりに応答を返す */
  fetch?: typeof fetch;
  /** APIが応答したときの使用量。断られた・途中で切れた応答も費用がかかるので呼ぶ */
  onUsage?: (entries: AiUsageEntry[]) => void;
}

/** Claudeに問題を作らせる。失敗は利用者に見せる文言で返す */
export async function generateAiQuestions(
  apiKey: string,
  input: AiQuestionsRequest,
  options: GenerateOptions = {},
): Promise<AiQuestionsResult> {
  const client = new Anthropic({
    apiKey,
    // 入力ページは待つ表示を出している。待たせすぎないよう、再試行は1回まで
    maxRetries: 1,
    timeout: 120_000,
    ...(options.fetch ? { fetch: options.fetch } : {}),
  });

  let response: Anthropic.Beta.BetaMessage;
  try {
    response = await client.beta.messages.create({
      model: MODEL,
      max_tokens: 16000,
      // 安全のための判定で断られたときは、別のモデルで続ける
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      output_config: { effort: "medium", format: { type: "json_schema", schema: SCHEMA } },
      system: SYSTEM,
      messages: [{ role: "user", content: prompt(input) }],
    });
  } catch (error) {
    console.error("AIで問題を作れませんでした", error);
    if (error instanceof Anthropic.AuthenticationError || error instanceof Anthropic.PermissionDeniedError) {
      return { ok: false, error: "AIのキーが使えません。サーバーの設定を確かめてください" };
    }
    if (error instanceof Anthropic.RateLimitError) {
      return { ok: false, error: "AIが混み合っています。少し待ってから、もう一度お試しください" };
    }
    if (error instanceof Anthropic.APIConnectionTimeoutError) {
      return { ok: false, error: "AIの応答が時間内に届きませんでした。問題数を減らしてお試しください" };
    }
    return { ok: false, error: "AIで問題を作れませんでした。もう一度お試しください" };
  }

  options.onUsage?.(usageEntries(response));

  if (response.stop_reason === "refusal") {
    return { ok: false, error: "このテーマでは問題を作れませんでした。テーマを変えてお試しください" };
  }
  if (response.stop_reason === "max_tokens") {
    return { ok: false, error: "AIの応答が長すぎて途中で切れました。問題数を減らしてお試しください" };
  }
  // 出力がスキーマに合わなかった応答は、JSONとして読めても使わない。
  // 使っているSDKの型にはまだ無い停止理由なので、文字列として比べる
  if ((response.stop_reason as string) === "schema_enforcement_failed") {
    return { ok: false, error: "AIの応答が決まった形になりませんでした。もう一度お試しください" };
  }
  const text = response.content.find((block) => block.type === "text");
  let output: unknown;
  try {
    output = JSON.parse(text?.type === "text" ? text.text : "");
  } catch {
    return { ok: false, error: "AIの応答を読み取れませんでした。もう一度お試しください" };
  }
  const questions = toAiQuestions(output, input);
  if (questions.length === 0) {
    return { ok: false, error: "使える問題ができませんでした。テーマを変えてお試しください" };
  }
  return { ok: true, questions };
}
