/** 外から届いた値の形の確認。 */
import { MAX_CUT_POINTS, type CutRule } from "../shared/cut";
import {
  GUESS_LIMIT,
  isThemeId,
  type AdminCommand,
  type AnswerInput,
  type AnswerTiming,
  type ExportKind,
  type Role,
} from "../shared/protocol";

export const isRole = (value: unknown): value is Role =>
  value === "player" || value === "screen" || value === "admin";

export const isExportKind = (value: unknown): value is ExportKind =>
  value === "ranking" || value === "teams" || value === "answers";

export const parseParticipantId = (value: unknown): string | null =>
  typeof value === "string" && value.length > 0 && value.length <= 64 ? value : null;

export const parseRequestId = (value: unknown): string | null =>
  typeof value === "string" && /^[A-Za-z0-9-]{16,64}$/.test(value) ? value : null;

/** 0以上の有限の数（ミリ秒）。それ以外は無いものとして扱う（古い画面・壊れた値で回答を断らない） */
const duration = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;

export function parseAnswer(value: unknown): (AnswerInput & AnswerTiming) | null {
  const { answerId, round, choice, value: guess, heldMs, rttMs } = (value ?? {}) as Record<string, unknown>;
  if (typeof answerId !== "string" || !/^[A-Za-z0-9-]{8,64}$/.test(answerId)) return null;
  if (!Number.isInteger(round)) return null;
  const base = { answerId, round: round as number };

  // 同点決勝の予想値。小数は6桁までにそろえる
  if (guess !== undefined) {
    if (choice !== undefined || typeof guess !== "number") return null;
    if (!Number.isFinite(guess) || Math.abs(guess) > GUESS_LIMIT) return null;
    return { ...base, value: Math.round(guess * 1e6) / 1e6 };
  }

  if (!Number.isInteger(choice)) return null;
  // 複数選択・順番選択は番号を並べた数字（4つまで）。問題に合うかは受付で確かめる
  if ((choice as number) < 1 || (choice as number) > 4321) return null;
  const timing: AnswerTiming = {};
  if (duration(heldMs) !== undefined) timing.heldMs = duration(heldMs);
  if (duration(rttMs) !== undefined) timing.rttMs = duration(rttMs);
  return { ...base, choice: choice as number, ...timing };
}

function parseCutRule(value: unknown): CutRule | null {
  const { type, value: amount } = (value ?? {}) as Record<string, unknown>;
  if (!Number.isInteger(amount)) return null;
  const n = amount as number;
  if (type === "points") return n >= 0 && n <= MAX_CUT_POINTS ? { type, value: n } : null;
  if (type === "percent") return n >= 1 && n <= 99 ? { type, value: n } : null;
  return null;
}

export function parseCommand(value: unknown): AdminCommand | null {
  const { type, number, theme, after, rule, section, shown } = (value ?? {}) as Record<string, unknown>;
  switch (type) {
    case "cut": {
      const parsed = parseCutRule(rule);
      return parsed && Number.isInteger(after) ? { type, after: after as number, rule: parsed } : null;
    }
    case "uncut":
      return Number.isInteger(section) ? { type, section: section as number } : null;
    case "start":
      return Number.isInteger(number) ? { type, number: number as number } : null;
    case "highlight":
      if (shown === undefined) return { type };
      return Number.isInteger(shown) ? { type, shown: shown as number } : null;
    case "showCut":
    case "ready":
    case "open":
    case "openTiebreak":
      if (number === undefined) return { type };
      return Number.isInteger(number) ? { type, number: number as number } : null;
    case "close":
    case "reveal":
    case "ranking":
    case "idle":
    case "intro":
    case "resume":
    case "resetAnswers":
    case "resetAll":
      return { type };
    case "theme":
      return isThemeId(theme) ? { type, theme } : null;
    default:
      return null;
  }
}
