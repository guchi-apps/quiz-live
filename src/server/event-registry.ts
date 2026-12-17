import { DurableObject } from "cloudflare:workers";
import {
  defaultSoundZeroMs,
  SOUND_KINDS,
  type SoundKind,
  type AccessCount,
  type AccessKind,
  type AccessLogResult,
  type EventSummary,
  type EventSummaryData,
} from "../shared/protocol";
import { ACCESS_RETENTION_MS } from "./access-log";
import { ipBlock, sha256 } from "./auth";

/** 台帳はサーバー全体で1つ。この名前のオブジェクトだけを使う */
export const REGISTRY_NAME = "all";

/** 管理キーを使わない大会の作成は、同じIP（IPv6は/64）で1時間にこの件数まで */
const CREATE_WINDOW_MS = 60 * 60 * 1000;
export const MAX_CREATES_PER_HOUR = 10;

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
      -- 管理キーを使わずに大会を作った記録（IPはハッシュで持つ）。1時間を過ぎた分は次の作成で消す
      CREATE TABLE IF NOT EXISTS event_creations (
        ip_hash TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      -- 10秒のカウントダウンの効果音。サーバー全体で1つ
      CREATE TABLE IF NOT EXISTS countdown_sound (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        data BLOB NOT NULL,
        -- 「0秒になる位置」（音の頭からのミリ秒）
        zero_ms INTEGER NOT NULL
      );
      -- ほかの効果音。サーバー全体で種類ごとに1つ
      CREATE TABLE IF NOT EXISTS sounds (
        kind TEXT PRIMARY KEY,
        data BLOB NOT NULL,
        zero_ms INTEGER NOT NULL
      );
      -- アクセスの件数（1時間・大会・種類ごと）。IPアドレスや端末の情報は持たない
      CREATE TABLE IF NOT EXISTS access_counts (
        hour INTEGER NOT NULL,
        event_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        count INTEGER NOT NULL,
        last_at INTEGER NOT NULL,
        PRIMARY KEY (hour, event_id, kind)
      );
    `);
  }

  // ---- 大会の作成 ----
  // 大会は誰でも作れる。作られすぎないように、管理キーを使わない作成だけを数える

  /** 作ってよければ記録して`true`。同じIP（IPv6は/64）で1時間に`MAX_CREATES_PER_HOUR`件まで */
  async allowCreate(ip: string, now = Date.now()): Promise<boolean> {
    const ipHash = await sha256(`ip:${ipBlock(ip)}`);
    // ここから下はawaitを挟まない（同時の作成が上限をすり抜けないように）
    const { sql } = this.ctx.storage;
    sql.exec("DELETE FROM event_creations WHERE created_at <= ?", now - CREATE_WINDOW_MS);
    const { n } = sql
      .exec<{ n: number }>("SELECT COUNT(*) AS n FROM event_creations WHERE ip_hash = ?", ipHash)
      .one();
    if (n >= MAX_CREATES_PER_HOUR) return false;
    sql.exec("INSERT INTO event_creations (ip_hash, created_at) VALUES (?, ?)", ipHash, now);
    return true;
  }

  // ---- 効果音 ----
  // 公開リポジトリに置けない音源なので、ここに持つ。読めるかどうかはWorkerが確かめる。
  // 10秒のカウントダウンだけは、前の版へ戻しても鳴るように`countdown_sound`のまま

  getSound(kind: SoundKind): { data: ArrayBuffer; zeroMs: number } | null {
    const { sql } = this.ctx.storage;
    const row = (
      kind === "countdown10"
        ? sql.exec<{ data: ArrayBuffer; zero_ms: number }>("SELECT data, zero_ms FROM countdown_sound")
        : sql.exec<{ data: ArrayBuffer; zero_ms: number }>("SELECT data, zero_ms FROM sounds WHERE kind = ?", kind)
    ).toArray()[0];
    return row ? { data: row.data, zeroMs: row.zero_ms } : null;
  }

  /** 登録してある種類。音源そのものは読まない */
  soundKinds(): SoundKind[] {
    const stored = new Set(
      this.ctx.storage.sql
        .exec<{ kind: string }>(
          "SELECT kind FROM sounds UNION ALL SELECT 'countdown10' AS kind FROM countdown_sound",
        )
        .toArray()
        .map((row) => row.kind),
    );
    return SOUND_KINDS.filter((kind) => stored.has(kind));
  }

  /** 登録・差し替え。位置は音源ごとに違うので、初期値へ戻す */
  setSound(kind: SoundKind, data: ArrayBuffer): void {
    const zeroMs = defaultSoundZeroMs(kind);
    const { sql } = this.ctx.storage;
    if (kind === "countdown10") {
      sql.exec("INSERT OR REPLACE INTO countdown_sound (id, data, zero_ms) VALUES (1, ?, ?)", data, zeroMs);
    } else {
      sql.exec("INSERT OR REPLACE INTO sounds (kind, data, zero_ms) VALUES (?, ?, ?)", kind, data, zeroMs);
    }
  }

  /** 音源が無ければ`false` */
  setSoundZero(kind: SoundKind, zeroMs: number): boolean {
    const { sql } = this.ctx.storage;
    const updated =
      kind === "countdown10"
        ? sql.exec("UPDATE countdown_sound SET zero_ms = ? RETURNING id", zeroMs)
        : sql.exec("UPDATE sounds SET zero_ms = ? WHERE kind = ? RETURNING kind", zeroMs, kind);
    return updated.toArray().length > 0;
  }

  deleteSound(kind: SoundKind): void {
    const { sql } = this.ctx.storage;
    if (kind === "countdown10") sql.exec("DELETE FROM countdown_sound");
    else sql.exec("DELETE FROM sounds WHERE kind = ?", kind);
  }

  // ---- アクセスの記録 ----

  /** アクセスを1件数える */
  countAccess(eventId: string, kind: AccessKind, now = Date.now()): void {
    this.pruneAccess(now);
    this.ctx.storage.sql.exec(
      `INSERT INTO access_counts (hour, event_id, kind, count, last_at) VALUES (?, ?, ?, 1, ?)
       ON CONFLICT (hour, event_id, kind) DO UPDATE SET
         count = count + 1,
         last_at = excluded.last_at`,
      now - (now % 3_600_000),
      eventId,
      kind,
      now,
    );
  }

  /** 残っている記録と、記録にある大会の大会名 */
  accessLog(now = Date.now()): Omit<AccessLogResult, "ok"> {
    this.pruneAccess(now);
    const { sql } = this.ctx.storage;
    const counts = sql
      .exec<{ hour: number; event_id: string; kind: string; count: number; last_at: number }>(
        "SELECT hour, event_id, kind, count, last_at FROM access_counts ORDER BY hour",
      )
      .toArray()
      .map((row): AccessCount => ({
        hour: row.hour,
        eventId: row.event_id,
        kind: row.kind as AccessKind,
        count: row.count,
        lastAt: row.last_at,
      }));
    const recorded = new Set(counts.map((row) => row.eventId));
    const titles: Record<string, string> = {};
    for (const event of this.list()) {
      if (event.title !== null && recorded.has(event.eventId)) titles[event.eventId] = event.title;
    }
    return { counts, titles };
  }

  private pruneAccess(now: number): void {
    this.ctx.storage.sql.exec("DELETE FROM access_counts WHERE hour < ?", now - ACCESS_RETENTION_MS);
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
