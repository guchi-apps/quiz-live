import packageJson from "../package.json";
import { isValidEventId } from "./event-id";
import { isAdminKey } from "./server/auth";
import {
  isExportKind,
  isRole,
  parseAnswer,
  parseCommand,
  parseParticipantId,
  parseRequestId,
} from "./server/input";
import { normalizeNickname, normalizeRecoveryCode, type JoinResponse } from "./server/participants";
import { identityCookie } from "./shared/identity";
import type { ApiResult } from "./shared/protocol";

export { QuizEvent } from "./server/quiz-event";

const EVENT_PATH = /^\/api\/events\/([^/]+)\/(ws|state|answers|config|commands|participants|recover|export|data)$/;

/** 受け付ける本文の上限（大会の設定が最も大きい） */
const MAX_BODY_BYTES = 512 * 1024;

const json = (body: unknown, status = 200) =>
  Response.json(body, { status, headers: { "Cache-Control": "no-store" } });

const failure = (status: number, error: string) =>
  json({ ok: false, error } satisfies ApiResult, status);

async function readJson(request: Request): Promise<unknown> {
  const text = await request.text();
  if (text.length > MAX_BODY_BYTES) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

const isAdminRequest = (request: Request, env: Env) =>
  isAdminKey(env, /^Bearer (.+)$/.exec(request.headers.get("Authorization") ?? "")?.[1]);

/** 登録・復帰の応答。Cookieはサーバーが発行する（画面で書いたCookieはSafariが7日で消す） */
function joinResponse(eventId: string, { status, body }: JoinResponse): Response {
  const response = json(body, status);
  if (body.ok) {
    response.headers.append("Set-Cookie", identityCookie(eventId, body));
  }
  return response;
}

async function handleEvent(
  request: Request,
  env: Env,
  eventId: string,
  action: string,
): Promise<Response> {
  // 大会ID1つにつきDurable Object1つが担当する。日本の参加者に近い拠点へ置く
  // （locationHintが効くのは、そのオブジェクトを最初に作るときだけ）
  const event = () => env.QUIZ_EVENT.getByName(eventId, { locationHint: "apac" });

  switch (`${request.method} ${action}`) {
    case "GET ws":
      if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
        return failure(426, "websocket upgrade required");
      }
      return event().fetch(request);

    case "GET state": {
      const role = new URL(request.url).searchParams.get("role") ?? "player";
      if (!isRole(role)) return failure(400, "invalid role");
      if (role === "admin" && !(await isAdminRequest(request, env))) {
        return failure(401, "管理キーが違います");
      }
      const participantId = parseParticipantId(request.headers.get("X-Participant-Id"));
      return json(await event().getState(role, participantId));
    }

    case "POST answers": {
      const body = (await readJson(request)) as { participantId?: unknown } | undefined;
      const input = parseAnswer(body);
      const result =
        input && (await event().answer(parseParticipantId(body?.participantId), input));
      return result ? json(result) : failure(400, "回答の形が正しくありません");
    }

    case "PUT config": {
      if (!(await isAdminRequest(request, env))) return failure(401, "管理キーが違います");
      const body = await readJson(request);
      if (body === undefined) return failure(400, "JSONとして読めません");
      const result = await event().uploadConfig(body);
      return json(result, result.ok ? 200 : result.details ? 400 : 409);
    }

    case "POST commands": {
      if (!(await isAdminRequest(request, env))) return failure(401, "管理キーが違います");
      const command = parseCommand(await readJson(request));
      if (!command) return failure(400, "操作の形が正しくありません");
      const result = await event().command(command);
      return json(result, result.ok ? 200 : 409);
    }

    case "GET export": {
      if (!(await isAdminRequest(request, env))) return failure(401, "管理キーが違います");
      const kind = new URL(request.url).searchParams.get("kind");
      if (!isExportKind(kind)) return failure(400, "invalid kind");
      const result = await event().exportCsv(kind);
      if (!result.ok) return failure(409, result.error);
      return new Response(result.csv, {
        headers: {
          "Content-Type": "text/csv; charset=utf-8",
          "Content-Disposition": `attachment; filename="${eventId}-${kind}.csv"`,
          "Cache-Control": "no-store",
        },
      });
    }

    case "DELETE data":
      if (!(await isAdminRequest(request, env))) return failure(401, "管理キーが違います");
      return json(await event().deleteData());

    case "POST participants": {
      const body = (await readJson(request)) as Record<string, unknown> | null | undefined;
      const requestId = parseRequestId(body?.requestId);
      if (!requestId) return failure(400, "登録の形が正しくありません");
      const nickname = normalizeNickname(body?.nickname);
      if (!nickname) return failure(400, "ニックネームは1〜16文字で入力してください");
      const teamCode = typeof body?.teamCode === "string" ? body.teamCode : null;
      return joinResponse(eventId, await event().register({ requestId, nickname, teamCode }));
    }

    case "POST recover": {
      const body = (await readJson(request)) as Record<string, unknown> | null | undefined;
      const nickname = normalizeNickname(body?.nickname);
      const code = normalizeRecoveryCode(body?.code);
      if (!nickname || !code) {
        return failure(400, "ニックネームと6桁の復帰コードを入力してください");
      }
      const ip = request.headers.get("CF-Connecting-IP") ?? "unknown";
      return joinResponse(eventId, await event().recover({ nickname, code, ip }));
    }

    default:
      return failure(405, "method not allowed");
  }
}

export default {
  async fetch(request, env): Promise<Response> {
    const { pathname } = new URL(request.url);

    // 稼働中の版の確認。deploy.ymlがshaを今回のコミットと突き合わせる
    if (pathname === "/api/app-version") {
      const sha = (env as { APP_COMMIT_SHA?: string }).APP_COMMIT_SHA ?? null;
      return json({ version: packageJson.version, sha });
    }

    const [, eventId, action] = EVENT_PATH.exec(pathname) ?? [];
    if (eventId !== undefined && action !== undefined) {
      if (!isValidEventId(eventId)) return failure(400, "invalid event id");
      return handleEvent(request, env, eventId, action);
    }

    return failure(404, "not found");
  },
} satisfies ExportedHandler<Env>;
