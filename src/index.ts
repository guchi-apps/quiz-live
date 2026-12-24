import packageJson from "../package.json";
import { isValidEventId, newEventId } from "./event-id";
import { recordAccess } from "./server/access-log";
import { isAdminKey, isOpsToken, isValidAccessKey, newAccessKey } from "./server/auth";
import { DeniedCap } from "./server/denied-cap";
import { generateAiQuestions, parseAiRequest } from "./server/ai-questions";
import { AI_QUESTIONS_FEATURE, type AiUsageEntry } from "./server/ai-usage";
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
import { NOT_FOUND_MESSAGE } from "./server/quiz-event";
import { REGISTRY_NAME } from "./server/event-registry";
import {
  MAX_IMAGE_BYTES,
  MAX_SOUND_BYTES,
  MAX_SOUND_ZERO_MS,
  SOUND_ZERO_HEADER,
  isSoundKind,
  soundSeconds,
  type SoundKind,
  type SoundListResult,
  type AccessKind,
  type AccessLogResult,
  type AiStatusResult,
  type ApiResult,
  type CreateEventResult,
  type EventListResult,
} from "./shared/protocol";

export { EventRegistry } from "./server/event-registry";
export { QuizEvent } from "./server/quiz-event";

const EVENT_PATH = /^\/api\/events\/([^/]+)\/(ws|state|answers|config|commands|participants|recover|export|players|data|access-key|images|ai-questions|sound|sounds)$/;
/** 保存した画像1枚の場所 */
const IMAGE_PATH = /^\/api\/events\/([^/]+)\/images\/([0-9a-f]{32})$/;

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

const bearer = (request: Request) =>
  /^Bearer (.+)$/.exec(request.headers.get("Authorization") ?? "")?.[1];

const isAdminRequest = (request: Request, env: Env) => isAdminKey(env, bearer(request));

const clientIp = (request: Request) => request.headers.get("CF-Connecting-IP") ?? "unknown";

/** 登録・復帰の応答。Cookieはサーバーが発行する（画面で書いたCookieはSafariが7日で消す） */
function joinResponse(eventId: string, { status, body }: JoinResponse): Response {
  const response = json(body, status);
  if (body.ok) {
    response.headers.append("Set-Cookie", identityCookie(eventId, body));
  }
  return response;
}

const notFound = () => failure(404, NOT_FOUND_MESSAGE);

/** 応答を待たせずに数える */
const count = (env: Env, ctx: ExecutionContext, eventId: string, kind: AccessKind) =>
  ctx.waitUntil(recordAccess(env, eventId, kind));

const deniedCap = new DeniedCap();

/**
 * キーを送って断られた分を数える。大会を指さないキー（管理者キー）は
 * `eventId`を省く。キーが無いものと、記録の上限を超えた分は数えない
 */
function countDenied(request: Request, env: Env, ctx: ExecutionContext, eventId = "") {
  if (bearer(request) && deniedCap.allow(clientIp(request))) {
    count(env, ctx, eventId, "auth_failed");
  }
}

// 大会ID1つにつきDurable Object1つが担当する。日本の参加者に近い拠点へ置く
// （locationHintが効くのは、そのオブジェクトを最初に作るときだけ）
const eventOf = (env: Env, eventId: string) =>
  env.QUIZ_EVENT.getByName(eventId, { locationHint: "apac" });

const registryOf = (env: Env) =>
  env.EVENT_REGISTRY.getByName(REGISTRY_NAME, { locationHint: "apac" });

/**
 * 大会の台帳へ、その大会の今の要約を書く。司会の操作の後は`record`、設定を読み出した
 * だけのときは`register`（最後の操作の時刻を進めない）。
 * 台帳は一覧を見るためだけのものなので、失敗しても操作そのものは失敗させない。
 */
async function syncRegistry(
  env: Env,
  eventId: string,
  method: "record" | "register" = "record",
): Promise<void> {
  try {
    const summary = await eventOf(env, eventId).summary();
    if (summary) await registryOf(env)[method](eventId, summary);
  } catch (error) {
    console.error("大会の台帳を更新できませんでした", eventId, error);
  }
}

/**
 * 選択肢の画像。`<img>`から読むのでキーは求めず、推測できないIDで守る。
 * 同じIDの中身は変わらないので、端末に長く残して取り直さない。
 */
async function imageResponse(env: Env, eventId: string, imageId: string): Promise<Response> {
  const data = await eventOf(env, eventId).getImage(imageId);
  if (!data) return failure(404, "画像がありません");
  return new Response(data, {
    headers: {
      "Content-Type": "image/jpeg",
      "Cache-Control": "public, max-age=31536000, immutable",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

/**
 * `/api/events`。POSTは大会の作成で、キーは要らない（管理者キーを送れば回数の制限を受けない）。
 * GETは大会の一覧で、管理者キーだけ
 */
async function handleEvents(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  if (request.method !== "POST" && request.method !== "GET") {
    return failure(405, "method not allowed");
  }
  const admin = await isAdminRequest(request, env);
  if (request.method === "GET") {
    if (!admin) {
      countDenied(request, env, ctx);
      return failure(401, "管理者キーが違います");
    }
    const events = await registryOf(env).list();
    return json({ ok: true, events } satisfies EventListResult);
  }
  if (!admin) {
    // 通らないキー付きの作成はキー無しと同じに扱うが、管理者キーを試されたことは記録に残す
    countDenied(request, env, ctx);
    // 以前の画面はアクセスキーを決めて送り、その値で大会を開く。作ると開けない大会になる
    if (await sendsAccessKey(request)) {
      return failure(409, "画面が新しくなりました。再読み込みしてから、もう一度お試しください");
    }
  }
  if (!admin && !(await registryOf(env).allowCreate(clientIp(request)))) {
    return failure(429, "大会を作りすぎています。1時間ほど待ってから、もう一度お試しください");
  }
  return createEvent(env, admin);
}

async function sendsAccessKey(request: Request): Promise<boolean> {
  const body = await readJson(request);
  return typeof body === "object" && body !== null && "accessKey" in body;
}

/** 大会を作る。IDとアクセスキーはここで決め、IDが使用済みなら作り直す。 */
async function createEvent(env: Env, admin: boolean): Promise<Response> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const eventId = newEventId();
    const event = eventOf(env, eventId);
    if (await event.create()) {
      const accessKey = newAccessKey();
      await event.setAccessKey(accessKey);
      await syncRegistry(env, eventId);
      return json({ ok: true, eventId, accessKey, admin } satisfies CreateEventResult, 201);
    }
  }
  return failure(503, "大会を作れませんでした。もう一度お試しください");
}

/** 効果音の応答。読める人が限られるので、キャッシュには残さない */
async function soundResponse(env: Env, kind: SoundKind): Promise<Response> {
  const sound = await registryOf(env).getSound(kind);
  if (!sound) return failure(404, "効果音が登録されていません");
  return new Response(sound.data, {
    headers: {
      "Content-Type": "audio/mpeg",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      [SOUND_ZERO_HEADER]: String(sound.zeroMs),
    },
  });
}

/** `?kind=`の効果音の種類。省くと10秒のカウントダウン（開いたままの前の版の画面のため） */
function soundKindOf(request: Request): SoundKind | null {
  const kind = new URL(request.url).searchParams.get("kind") ?? "countdown10";
  return isSoundKind(kind) ? kind : null;
}

async function soundList(env: Env): Promise<Response> {
  return json({ ok: true, sounds: await registryOf(env).soundKinds() } satisfies SoundListResult);
}

/** MP3の先頭（ID3タグかフレームの同期語）か */
function looksLikeMp3(data: ArrayBuffer): boolean {
  const [a, b, c] = new Uint8Array(data);
  return (a === 0x49 && b === 0x44 && c === 0x33) || (a === 0xff && ((b ?? 0) & 0xe0) === 0xe0);
}

/** `/api/sound`（登録・試聴・削除）と`/api/sounds`（登録してある種類）。管理者キーだけ */
async function handleSound(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  if (!(await isAdminRequest(request, env))) {
    countDenied(request, env, ctx);
    return failure(401, "管理者キーが違います");
  }
  const registry = registryOf(env);
  if (new URL(request.url).pathname === "/api/sounds") {
    return request.method === "GET" ? soundList(env) : failure(405, "method not allowed");
  }
  const kind = soundKindOf(request);
  if (!kind) return failure(400, "効果音の種類が正しくありません");
  switch (request.method) {
    case "GET":
      return soundResponse(env, kind);
    case "PUT": {
      if (Number(request.headers.get("Content-Length")) > MAX_SOUND_BYTES) {
        return failure(413, "ファイルが大きすぎます（1.5MBまで）");
      }
      const data = await request.arrayBuffer();
      if (data.byteLength > MAX_SOUND_BYTES) return failure(413, "ファイルが大きすぎます（1.5MBまで）");
      if (!looksLikeMp3(data)) return failure(400, "MP3のファイルを選んでください");
      await registry.setSound(kind, data);
      return json({ ok: true });
    }
    case "PATCH": {
      if (soundSeconds(kind) === null) return failure(400, "この効果音は開始時刻を変えられません");
      const body = (await readJson(request)) as Record<string, unknown> | null | undefined;
      const zeroMs = body?.zeroMs;
      if (typeof zeroMs !== "number" || !Number.isInteger(zeroMs) || zeroMs < 0 || zeroMs > MAX_SOUND_ZERO_MS) {
        return failure(400, "位置は0〜60秒で指定してください");
      }
      if (!(await registry.setSoundZero(kind, zeroMs))) return failure(404, "効果音が登録されていません");
      return json({ ok: true });
    }
    case "DELETE":
      await registry.deleteSound(kind);
      return json({ ok: true });
    default:
      return failure(405, "method not allowed");
  }
}

/** `/api/access`。アクセスの記録。管理者キーだけ */
async function handleAccessLog(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  if (request.method !== "GET") return failure(405, "method not allowed");
  if (!(await isAdminRequest(request, env))) {
    countDenied(request, env, ctx);
    return failure(401, "管理者キーが違います");
  }
  return json({ ok: true, ...(await registryOf(env).accessLog()) } satisfies AccessLogResult);
}

/** `/api/ai-usage`。status-hubがAIの使用量を読む。`OPS_API_TOKEN`だけで、管理者キーでは通さない */
async function handleAiUsage(request: Request, env: Env): Promise<Response> {
  if (request.method !== "GET") return failure(405, "method not allowed");
  if (!(await isOpsToken(env, bearer(request)))) return failure(401, "認証が必要です");
  return json(await registryOf(env).aiUsage());
}

/** 使用量を記録する。記録に失敗しても、問題の作成は失敗させない */
async function recordAiUsage(env: Env, entries: AiUsageEntry[]): Promise<void> {
  try {
    await registryOf(env).recordAiUsage(AI_QUESTIONS_FEATURE, entries);
  } catch (error) {
    console.error("AIの使用量を記録できませんでした", error);
  }
}

/**
 * 大会の司会の操作は、管理者キーか、その大会のアクセスキーで通す。
 * 管理者キーを先に確かめるので、失敗回数の上限に掛かっていても管理者キーは使える。
 */
async function authorize(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  eventId: string,
): Promise<{ viaAccessKey: boolean } | Response> {
  if (await isAdminRequest(request, env)) return { viaAccessKey: false };
  const key = bearer(request);
  const result = key
    ? await eventOf(env, eventId).checkAccessKey(key, clientIp(request))
    : "denied";
  switch (result) {
    case "ok":
      return { viaAccessKey: true };
    case "not_found":
      return notFound();
    case "limited":
      return failure(429, "何度も間違えています。1分待ってから、もう一度お試しください");
    case "denied":
      // キーがあるときの`denied`は、大会が存在するときだけ
      countDenied(request, env, ctx, eventId);
      return failure(401, "アクセスキーが違います");
  }
}

async function handleEvent(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  eventId: string,
  action: string,
): Promise<Response> {
  const event = () => eventOf(env, eventId);

  switch (`${request.method} ${action}`) {
    case "GET ws":
      if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
        return failure(426, "websocket upgrade required");
      }
      return event().fetch(request);

    case "GET state": {
      const role = new URL(request.url).searchParams.get("role") ?? "player";
      if (!isRole(role)) return failure(400, "invalid role");
      let viaAccessKey = false;
      if (role === "admin") {
        const auth = await authorize(request, env, ctx, eventId);
        if (auth instanceof Response) return auth;
        viaAccessKey = auth.viaAccessKey;
      }
      const participantId = parseParticipantId(request.headers.get("X-Participant-Id"));
      const state = await event().getState(role, participantId, viaAccessKey);
      return state ? json(state) : notFound();
    }

    case "POST answers": {
      const body = (await readJson(request)) as { participantId?: unknown } | undefined;
      const input = parseAnswer(body);
      const result =
        input && (await event().answer(parseParticipantId(body?.participantId), input));
      if (result === "not_found") return notFound();
      return result ? json(result) : failure(400, "回答を受け付けられませんでした。画面を読み込み直してください");
    }

    case "GET config": {
      const auth = await authorize(request, env, ctx, eventId);
      if (auth instanceof Response) return auth;
      const result = await event().getConfig();
      if (!result) return notFound();
      // この機能より前に作った大会も、入力ページを開いたときに台帳へ載せる
      await syncRegistry(env, eventId, "register");
      return json(result);
    }

    case "PUT config": {
      const auth = await authorize(request, env, ctx, eventId);
      if (auth instanceof Response) return auth;
      const body = await readJson(request);
      if (body === undefined) return failure(400, "設定ファイルを読み取れません");
      const result = await event().uploadConfig(body);
      if (!result) return notFound();
      if (result.ok) await syncRegistry(env, eventId);
      return json(result, result.ok ? 200 : result.details ? 400 : 409);
    }

    // 司会用画面を開ける人（管理者キー・その大会のアクセスキー）だけが聴ける
    case "GET sound":
    case "GET sounds": {
      const auth = await authorize(request, env, ctx, eventId);
      if (auth instanceof Response) return auth;
      if ((await event().summary()) === null) return notFound();
      if (action === "sounds") return soundList(env);
      const kind = soundKindOf(request);
      return kind ? soundResponse(env, kind) : failure(400, "効果音の種類が正しくありません");
    }

    case "POST images": {
      const auth = await authorize(request, env, ctx, eventId);
      if (auth instanceof Response) return auth;
      if (Number(request.headers.get("Content-Length")) > MAX_IMAGE_BYTES) {
        return failure(413, "画像が大きすぎます");
      }
      const result = await event().addImage(await request.arrayBuffer());
      if (!result) return notFound();
      return json(result, result.ok ? 201 : 400);
    }

    case "POST commands": {
      const auth = await authorize(request, env, ctx, eventId);
      if (auth instanceof Response) return auth;
      const command = parseCommand(await readJson(request));
      if (!command) return failure(400, "操作できませんでした。画面を読み込み直してください");
      const result = await event().command(command);
      if (!result) return notFound();
      if (result.ok) await syncRegistry(env, eventId);
      return json(result, result.ok ? 200 : 409);
    }

    case "GET players": {
      const auth = await authorize(request, env, ctx, eventId);
      if (auth instanceof Response) return auth;
      const result = await event().players();
      return result ? json(result) : notFound();
    }

    case "GET export": {
      const auth = await authorize(request, env, ctx, eventId);
      if (auth instanceof Response) return auth;
      const kind = new URL(request.url).searchParams.get("kind");
      if (!isExportKind(kind)) return failure(400, "invalid kind");
      const result = await event().exportCsv(kind);
      if (!result) return notFound();
      if (!result.ok) return failure(409, result.error);
      return new Response(result.csv, {
        headers: {
          "Content-Type": "text/csv; charset=utf-8",
          "Content-Disposition": `attachment; filename="${eventId}-${kind}.csv"`,
          "Cache-Control": "no-store",
        },
      });
    }

    case "DELETE data": {
      const auth = await authorize(request, env, ctx, eventId);
      if (auth instanceof Response) return auth;
      const result = await event().deleteData();
      if (!result) return notFound();
      await syncRegistry(env, eventId);
      return json(result);
    }

    // 決める・変えるのは作成者（管理者キー）だけ。手伝う人が締め出せないようにする
    case "PUT access-key": {
      if (!(await isAdminRequest(request, env))) {
        countDenied(request, env, ctx);
        return failure(401, "管理者キーが違います");
      }
      const body = (await readJson(request)) as Record<string, unknown> | null | undefined;
      const key = body?.accessKey;
      if (!isValidAccessKey(key)) {
        return failure(400, "アクセスキーは半角の英数字・記号で4〜64文字にしてください");
      }
      if (!(await event().setAccessKey(key))) return notFound();
      await syncRegistry(env, eventId);
      return json({ ok: true });
    }

    // AIで問題を作る。費用がかかるので管理者キーだけ（アクセスキー・通行証は通さない）
    case "GET ai-questions":
    case "POST ai-questions": {
      if (!(await isAdminRequest(request, env))) {
        countDenied(request, env, ctx);
        return failure(401, "管理者キーが違います");
      }
      if ((await event().summary()) === null) return notFound();
      const apiKey = (env as { ANTHROPIC_API_KEY?: string }).ANTHROPIC_API_KEY;
      if (request.method === "GET") {
        return json({ ok: true, configured: Boolean(apiKey) } satisfies AiStatusResult);
      }
      if (!apiKey) return failure(503, "AIの設定がされていないため使えません");
      const input = parseAiRequest(await readJson(request));
      if (!input) return failure(400, "テーマ（100文字まで）と問題数（1〜10問）を指定してください");
      const result = await generateAiQuestions(apiKey, input, {
        onUsage: (entries) => ctx.waitUntil(recordAiUsage(env, entries)),
      });
      return json(result, result.ok ? 200 : 502);
    }

    case "POST participants": {
      const body = (await readJson(request)) as Record<string, unknown> | null | undefined;
      const requestId = parseRequestId(body?.requestId);
      if (!requestId) return failure(400, "登録できませんでした。画面を読み込み直してください");
      const nickname = normalizeNickname(body?.nickname);
      if (!nickname) return failure(400, "ニックネームは1〜16文字で入力してください");
      const teamCode = typeof body?.teamCode === "string" ? body.teamCode : null;
      const input = { requestId, nickname, teamCode };
      return joinResponse(eventId, await event().register(input, eventId));
    }

    case "POST recover": {
      const body = (await readJson(request)) as Record<string, unknown> | null | undefined;
      const nickname = normalizeNickname(body?.nickname);
      const code = normalizeRecoveryCode(body?.code);
      if (!nickname || !code) {
        return failure(400, "ニックネームと6桁の復帰コードを入力してください");
      }
      const ip = clientIp(request);
      const recovered = await event().recover({ nickname, code, ip });
      if (recovered.body.ok) count(env, ctx, eventId, "recover");
      return joinResponse(eventId, recovered);
    }

    default:
      return failure(405, "method not allowed");
  }
}

export default {
  async fetch(request, env, ctx): Promise<Response> {
    const { pathname } = new URL(request.url);

    // 稼働中の版の確認。deploy.ymlがshaを今回のコミットと突き合わせる
    if (pathname === "/api/app-version") {
      const sha = (env as { APP_COMMIT_SHA?: string }).APP_COMMIT_SHA ?? null;
      return json({ version: packageJson.version, sha });
    }

    if (pathname === "/api/ai-usage") return handleAiUsage(request, env);
    if (pathname === "/api/events") return handleEvents(request, env, ctx);
    if (pathname === "/api/access") return handleAccessLog(request, env, ctx);
    if (pathname === "/api/sound" || pathname === "/api/sounds") return handleSound(request, env, ctx);

    const [, imageEventId, imageId] = IMAGE_PATH.exec(pathname) ?? [];
    if (imageEventId !== undefined && imageId !== undefined) {
      if (!isValidEventId(imageEventId)) return failure(400, "invalid event id");
      if (request.method !== "GET") return failure(405, "method not allowed");
      return imageResponse(env, imageEventId, imageId);
    }

    const [, eventId, action] = EVENT_PATH.exec(pathname) ?? [];
    if (eventId !== undefined && action !== undefined) {
      if (!isValidEventId(eventId)) return failure(400, "invalid event id");
      return handleEvent(request, env, ctx, eventId, action);
    }

    return failure(404, "not found");
  },
} satisfies ExportedHandler<Env>;
