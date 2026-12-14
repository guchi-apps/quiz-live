import type { AccessKind } from "../shared/protocol";
import { REGISTRY_NAME } from "./event-registry";

/** 記録を残す期間。これより古い分は次の記録か読み出しで消す */
export const ACCESS_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;

/**
 * アクセスを1件数える。記録は台帳に置く。
 * 記録に失敗しても、登録や接続そのものは失敗させない。
 */
export async function recordAccess(env: Env, eventId: string, kind: AccessKind): Promise<void> {
  try {
    await env.EVENT_REGISTRY.getByName(REGISTRY_NAME, { locationHint: "apac" }).countAccess(
      eventId,
      kind,
    );
  } catch (error) {
    console.error("アクセスを記録できませんでした", eventId, kind, error);
  }
}
