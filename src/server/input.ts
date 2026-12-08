/** 外から届いた値の形の確認。 */
import type { AdminCommand, AnswerInput, ExportKind, Role } from "../shared/protocol";

export const isRole = (value: unknown): value is Role =>
  value === "player" || value === "screen" || value === "admin";

export const isExportKind = (value: unknown): value is ExportKind =>
  value === "ranking" || value === "teams" || value === "answers";

export const parseParticipantId = (value: unknown): string | null =>
  typeof value === "string" && value.length > 0 && value.length <= 64 ? value : null;

export const parseRequestId = (value: unknown): string | null =>
  typeof value === "string" && /^[A-Za-z0-9-]{16,64}$/.test(value) ? value : null;

export function parseAnswer(value: unknown): AnswerInput | null {
  const { answerId, round, choice } = (value ?? {}) as Record<string, unknown>;
  if (typeof answerId !== "string" || !/^[A-Za-z0-9-]{8,64}$/.test(answerId)) return null;
  if (!Number.isInteger(round) || !Number.isInteger(choice)) return null;
  if ((choice as number) < 1 || (choice as number) > 4) return null;
  return { answerId, round: round as number, choice: choice as number };
}

export function parseCommand(value: unknown): AdminCommand | null {
  const { type, number } = (value ?? {}) as Record<string, unknown>;
  switch (type) {
    case "open":
      if (number === undefined) return { type };
      return Number.isInteger(number) ? { type, number: number as number } : null;
    case "close":
    case "reveal":
    case "ranking":
    case "idle":
    case "resetAnswers":
    case "resetAll":
      return { type };
    default:
      return null;
  }
}
