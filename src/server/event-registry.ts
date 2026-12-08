import { DurableObject } from "cloudflare:workers";
import type { EventSummary, EventSummaryData } from "../shared/protocol";

/** 台帳はサーバー全体で1つ。この名前のオブジェクトだけを使う */
export const REGISTRY_NAME = "all";

/**
 * 作成した大会の台帳。大会の一覧画面（管理キーのみ）が読む。
 *
 * 大会のDurable Objectは自分の大会IDを知らないため、書き込みはWorkerが
 * 司会の操作の後に行う。一覧を見るたびに全大会へ問い合わせないための写しなので、
 * 値は最後に操作した時点のものになる。
 */
export class EventRegistry extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // 前の版へ戻しても読み書きできるように、以後の変更は列・テーブルの追加に限る
    ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS events (
        event_id TEXT PRIMARY KEY,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        summary TEXT NOT NULL
      );
    `);
  }

  /** 大会の要約を書く。作成の時刻は、最初に載せたときだけ決める */
  record(eventId: string, summary: EventSummaryData, now = Date.now()): void {
    this.ctx.storage.sql.exec(
      `INSERT INTO events (event_id, created_at, updated_at, summary) VALUES (?, ?, ?, ?)
       ON CONFLICT (event_id) DO UPDATE SET updated_at = excluded.updated_at, summary = excluded.summary`,
      eventId,
      summary.createdAt ?? now,
      now,
      JSON.stringify(summary),
    );
  }

  /** 作成の新しい順 */
  list(): EventSummary[] {
    return this.ctx.storage.sql
      .exec<{ event_id: string; created_at: number; updated_at: number; summary: string }>(
        "SELECT event_id, created_at, updated_at, summary FROM events ORDER BY created_at DESC, event_id",
      )
      .toArray()
      .map((row) => ({
        ...(JSON.parse(row.summary) as EventSummaryData),
        eventId: row.event_id,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      }));
  }
}
