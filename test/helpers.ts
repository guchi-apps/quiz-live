import { runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { expect } from "vitest";
import type { Progress } from "../src/server/views";
import type {
  AdminCommand,
  AnswerResult,
  EventState,
  Role,
  ServerMessage,
} from "../src/shared/protocol";

export const ADMIN_KEY = "test-admin-key";

export const request = (path: string, init?: RequestInit) =>
  exports.default.fetch(new Request(`https://example.com${path}`, init));

const adminHeaders = { Authorization: `Bearer ${ADMIN_KEY}` };

export const config = (overrides: Record<string, unknown> = {}) => ({
  title: "テスト大会",
  graceSeconds: 10,
  tiebreak: { type: "numeric", upToRank: 3 },
  questions: [
    { q: "1問目", choices: ["あ", "い", "う", "え"], answer: 3, note: "ヒミツの解説" },
    { q: "2問目", choices: ["〇", "×"], answer: 1, seconds: 20 },
  ],
  tiebreakQuestions: [{ q: "数値予想", answer: 333 }],
  ...overrides,
});

export const stubOf = (eventId: string) => env.QUIZ_EVENT.getByName(eventId);

/** 決まったIDの大会を作成済みにする（画面からの作成はIDがランダム） */
export const create = (eventId: string) => stubOf(eventId).create();

/** 大会を作成して（作成済みならそのまま）、設定を読み込む。 */
export async function upload(eventId: string, body: unknown) {
  await create(eventId);
  return request(`/api/events/${eventId}/config`, {
    method: "PUT",
    headers: adminHeaders,
    body: JSON.stringify(body),
  });
}

export function command(eventId: string, body: AdminCommand) {
  return request(`/api/events/${eventId}/commands`, {
    method: "POST",
    headers: adminHeaders,
    body: JSON.stringify(body),
  });
}

export async function run(eventId: string, ...commands: AdminCommand[]) {
  for (const body of commands) expect((await command(eventId, body)).status).toBe(200);
}

/** 設定を読み込み、参加者を1人登録した大会を作る。 */
export async function setup(eventId: string, overrides: Record<string, unknown> = {}) {
  expect((await upload(eventId, config(overrides))).status).toBe(200);
  const participantId = await stubOf(eventId).addParticipant({
    nickname: "たろう",
    teamCode: null,
    recoveryHash: "hash",
  });
  return participantId;
}

export async function state<T extends EventState = EventState>(
  eventId: string,
  role: Role,
  participantId?: string,
): Promise<T> {
  const response = await request(`/api/events/${eventId}/state?role=${role}`, {
    headers: {
      ...(role === "admin" ? adminHeaders : {}),
      ...(participantId ? { "X-Participant-Id": participantId } : {}),
    },
  });
  expect(response.status).toBe(200);
  return response.json();
}

export async function answer(
  eventId: string,
  participantId: string,
  answerId: string,
  round: number,
  choice: number,
): Promise<AnswerResult> {
  const response = await request(`/api/events/${eventId}/answers`, {
    method: "POST",
    body: JSON.stringify({ participantId, answerId, round, choice }),
  });
  expect(response.status).toBe(200);
  return response.json();
}

/** 時間を進める代わりに、出題の開始と締め切りを過去へずらす。 */
export function elapse(eventId: string, ms: number) {
  return runInDurableObject(stubOf(eventId), (_instance, ctx) => {
    const progress = ctx.storage.kv.get<Progress>("progress")!;
    ctx.storage.kv.put("progress", {
      ...progress,
      startedAt: progress.startedAt - ms,
      deadline: progress.deadline - ms,
    });
  });
}

export function countRows(
  eventId: string,
  table: "answers" | "answer_ids" | "tiebreak_answers" | "tiebreak_answer_ids",
) {
  return runInDurableObject(
    stubOf(eventId),
    (_instance, ctx) =>
      ctx.storage.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`).one().n,
  );
}

/** WebSocketでつなぐ。届いたメッセージは順に取り出せる。 */
export async function socket(eventId: string, role: Role, query = "") {
  const response = await request(`/api/events/${eventId}/ws?role=${role}${query}`, {
    headers: { Upgrade: "websocket" },
  });
  expect(response.status).toBe(101);
  const ws = response.webSocket!;
  const queue: string[] = [];
  let wake = () => {};
  ws.addEventListener("message", (event) => {
    queue.push(event.data as string);
    wake();
  });
  ws.accept();

  const next = async (): Promise<string> => {
    while (queue.length === 0) await new Promise<void>((resolve) => (wake = resolve));
    return queue.shift()!;
  };
  /** 条件に合う状態が届くまで読み進める */
  const nextState = async <T extends EventState>(matches: (state: T) => boolean = () => true) => {
    for (;;) {
      const message = JSON.parse(await next()) as ServerMessage;
      if (message.type === "state" && matches(message.state as T)) return message.state as T;
    }
  };

  return {
    ws,
    next,
    nextState,
    send: (message: unknown) => ws.send(JSON.stringify(message)),
    close: () => ws.close(1000),
  };
}
