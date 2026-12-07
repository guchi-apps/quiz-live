import packageJson from "../package.json";
import { isValidEventId } from "./event-id";

export { QuizEvent } from "./quiz-event";

const EVENT_SOCKET_PATH = /^\/api\/events\/([^/]+)\/ws$/;

export default {
  async fetch(request, env): Promise<Response> {
    const { pathname } = new URL(request.url);

    // 稼働中の版の確認。deploy.ymlがshaを今回のコミットと突き合わせる
    if (pathname === "/api/app-version") {
      const sha = (env as { APP_COMMIT_SHA?: string }).APP_COMMIT_SHA ?? null;
      return Response.json(
        { version: packageJson.version, sha },
        { headers: { "Cache-Control": "no-store" } },
      );
    }

    const eventId = EVENT_SOCKET_PATH.exec(pathname)?.[1];
    if (eventId !== undefined) {
      if (!isValidEventId(eventId)) {
        return new Response("invalid event id", { status: 400 });
      }
      if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
        return new Response("websocket upgrade required", { status: 426 });
      }
      // 大会ID1つにつきDurable Object1つが担当する
      return env.QUIZ_EVENT.getByName(eventId).fetch(request);
    }

    return new Response("not found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
