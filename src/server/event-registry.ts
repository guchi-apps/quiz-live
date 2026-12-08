import { DurableObject } from "cloudflare:workers";
import type { EventSummary, EventSummaryData } from "../shared/protocol";

/** 台帳はサーバー全体で1つ。この名前のオブジェクトだけを使う */
export const REGISTRY_NAME = "all";

/**
 * 作成した大会の台帳。大会の一覧画面（管理キーのみ）が読む。
 *
 * 大会のDurable Objectは自分の大会IDを知らないため、書き込みはWorkerが
 * 司会の操作の後に行う。一覧を見るたびに全大会へ問い合わせないための写しなので、
 * 値は最後に操作した時点（操作していない大会は載せた時点）のものになる。
 */
export class EventRegistry extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // 前の版へ戻しても読み書きできるように、以後の変更は列・テーブルの追加に限る
    ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS events (
        event_id TEXT PRIMARY KEY,
        -- 作成した時刻。この機能より前に作った大会は分からないのでNULL
        created_at INTEGER,
        updated_at INTEGER NOT NULL,
        summary TEXT NOT NULL
      );
    `);
  }

  /**
   * 大会の要約を書く。データを削除した大会は、大会名・問題数・参加者数を前の値のまま残す
   * （開催の記録として。ニックネームや問題文はもともと台帳に持たない）
   */
  record(eventId: string, summary: EventSummaryData, now = Date.now()): void {
    let stored = summary;
    if (summary.ended && summary.title === null) {
      const previous = this.ctx.storage.sql
        .exec<{ summary: string }>("SELECT summary FROM events WHERE event_id = ?", eventId)
        .toArray()[0];
      const before = previous && (JSON.parse(previous.summary) as EventSummaryData);
      if (before && before.title !== null) {
        const { title, mode, questions, asked, participants } = before;
        stored = { ...summary, title, mode, questions, asked, participants };
      }
    }
    this.ctx.storage.sql.exec(
      `INSERT INTO events (event_id, created_at, updated_at, summary) VALUES (?, ?, ?, ?)
       ON CONFLICT (event_id) DO UPDATE SET
         created_at = COALESCE(excluded.created_at, created_at),
         updated_at = excluded.updated_at,
         summary = excluded.summary`,
      eventId,
      summary.createdAt,
      now,
      JSON.stringify(stored),
    );
  }

  /**
   * 台帳に無い大会だけを載せる。設定を読み出しただけのときに使う。
   * 操作ではないので、載っている大会は変えず、新しく載せる大会の最後の操作は不明（0）にする
   */
  register(eventId: string, summary: EventSummaryData): void {
    this.ctx.storage.sql.exec(
      `INSERT INTO events (event_id, created_at, updated_at, summary) VALUES (?, ?, 0, ?)
       ON CONFLICT (event_id) DO NOTHING`,
      eventId,
      summary.createdAt,
      JSON.stringify(summary),
    );
  }

  /** 作成の新しい順 */
  list(): EventSummary[] {
    return this.ctx.storage.sql
      .exec<{ event_id: string; created_at: number | null; updated_at: number; summary: string }>(
        // 作成の時刻が分からない大会は最後に、最後の操作の新しい順で並べる
        "SELECT event_id, created_at, updated_at, summary FROM events ORDER BY created_at IS NULL, created_at DESC, updated_at DESC",
      )
      .toArray()
      .map((row) => ({
        ...(JSON.parse(row.summary) as EventSummaryData),
        eventId: row.event_id,
        createdAt: row.created_at,
        updatedAt: row.updated_at || null,
      }));
  }
}
