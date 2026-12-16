import { DurableObject } from "cloudflare:workers";
import {
  DEFAULT_SOUND_ZERO_MS,
  type AccessCount,
  type AccessKind,
  type AccessLogResult,
  type EventSummary,
  type EventSummaryData,
} from "../shared/protocol";
import { ACCESS_RETENTION_MS } from "./access-log";
import { accessKeyHash, isValidAccessKey, sha256 } from "./auth";

/** 台帳はサーバー全体で1つ。この名前のオブジェクトだけを使う */
export const REGISTRY_NAME = "all";

/**
 * 作成用のキーの失敗は、同じIPで1分にこの回数まで。
 * 4桁の数字のような短いキーを許すので、大会のアクセスキー（10回）より絞る
 */
const CREATE_KEY_FAILURE_WINDOW_MS = 60_000;
export const MAX_CREATE_KEY_FAILURES = 5;

export type CreateKeyResult = "ok" | "denied" | "limited";

/** 保存する作成用のキー。キーそのものは持たない */
interface StoredCreateKey {
  salt: string;
  hash: string;
}

const createKeyHash = (salt: string, key: string) => accessKeyHash(`create:${salt}`, key);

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
      -- 作成用のキーを間違えた記録（IPはハッシュで持つ）。1分を過ぎた分は次の照合で消す
      CREATE TABLE IF NOT EXISTS create_key_failures (
        ip_hash TEXT NOT NULL,
        failed_at INTEGER NOT NULL
      );
      -- カウントダウンの効果音。サーバー全体で1つ
      CREATE TABLE IF NOT EXISTS countdown_sound (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        data BLOB NOT NULL,
        -- 「0秒になる位置」（音の頭からのミリ秒）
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

  // ---- 作成用のキー ----
  // 管理者が一覧画面で決め、大会を作る人に配る。大会の作成だけに使え、一覧や他の大会は開けない

  /** 作成用のキーが決まっているか */
  hasCreateKey(): boolean {
    return this.ctx.storage.kv.get<StoredCreateKey>("createKey") !== undefined;
  }

  /** 作成用のキーを決める・変える。`null`で止める */
  async setCreateKey(key: string | null): Promise<void> {
    if (key === null) {
      this.ctx.storage.kv.delete("createKey");
    } else {
      const salt = crypto.randomUUID();
      const hash = await createKeyHash(salt, key);
      this.ctx.storage.kv.put("createKey", { salt, hash } satisfies StoredCreateKey);
    }
    // 変えたら、前のキーでの失敗は数え直す
    this.ctx.storage.sql.exec("DELETE FROM create_key_failures");
  }

  /** 作成用のキーを照合する。失敗は同じIPで1分に`MAX_CREATE_KEY_FAILURES`回まで */
  async checkCreateKey(key: unknown, ip: string, now = Date.now()): Promise<CreateKeyResult> {
    const stored = this.ctx.storage.kv.get<StoredCreateKey>("createKey");
    const ipHash = await sha256(`ip:${ip}`);
    const hash = stored && isValidAccessKey(key) ? await createKeyHash(stored.salt, key) : null;
    // ここから下はawaitを挟まない（同時の試行が上限をすり抜けないように）

    const { sql, kv } = this.ctx.storage;
    sql.exec(
      "DELETE FROM create_key_failures WHERE failed_at <= ?",
      now - CREATE_KEY_FAILURE_WINDOW_MS,
    );
    const { n } = sql
      .exec<{ n: number }>("SELECT COUNT(*) AS n FROM create_key_failures WHERE ip_hash = ?", ipHash)
      .one();
    if (n >= MAX_CREATE_KEY_FAILURES) return "limited";
    // 照合の間に変えられていたら、新しいキーとは比べず失敗にする
    if (hash !== null && kv.get<StoredCreateKey>("createKey")?.hash === hash) return "ok";
    sql.exec("INSERT INTO create_key_failures (ip_hash, failed_at) VALUES (?, ?)", ipHash, now);
    return "denied";
  }

  // ---- カウントダウンの効果音 ----
  // 公開リポジトリに置けない音源なので、ここに持つ。読めるかどうかはWorkerが確かめる

  getSound(): { data: ArrayBuffer; zeroMs: number } | null {
    const row = this.ctx.storage.sql
      .exec<{ data: ArrayBuffer; zero_ms: number }>("SELECT data, zero_ms FROM countdown_sound")
      .toArray()[0];
    return row ? { data: row.data, zeroMs: row.zero_ms } : null;
  }

  /** 登録・差し替え。位置は音源ごとに違うので、初期値へ戻す */
  setSound(data: ArrayBuffer): void {
    this.ctx.storage.sql.exec(
      "INSERT OR REPLACE INTO countdown_sound (id, data, zero_ms) VALUES (1, ?, ?)",
      data,
      DEFAULT_SOUND_ZERO_MS,
    );
  }

  /** 音源が無ければ`false` */
  setSoundZero(zeroMs: number): boolean {
    return (
      this.ctx.storage.sql.exec("UPDATE countdown_sound SET zero_ms = ? RETURNING id", zeroMs).toArray()
        .length > 0
    );
  }

  deleteSound(): void {
    this.ctx.storage.sql.exec("DELETE FROM countdown_sound");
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
