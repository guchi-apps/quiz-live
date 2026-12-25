#!/usr/bin/env node
/**
 * 200人分の端末を再現する負荷試験。手順は README の「負荷試験」。
 *
 *   npm run build:client
 *   QUIZ_ADMIN_KEY=<管理者キー> node scripts/load-test.mjs --url http://localhost:8787
 *
 * 端末の動き（再接続・切断中の状態確認・回答の送り直し）は、参加者画面と同じ
 * `connect()`（`public/build/` の出力）をそのまま使う。
 * 毎回新しい大会を作り、終わったら（途中で失敗しても）大会のデータを削除する。
 */
import { parseArgs } from "node:util";
import { connect } from "../public/build/client/common/connection.js";

const { values } = parseArgs({
  options: {
    url: { type: "string", default: `http://localhost:${process.env.PORT || 8787}` },
    players: { type: "string", default: "200" },
    questions: { type: "string", default: "20" },
    seconds: { type: "string", default: "15" },
    grace: { type: "string", default: "10" },
    /** 各問で回線を切る端末の割合 */
    drop: { type: "string", default: "0.2" },
    /** 二重送信をする端末の割合 */
    duplicate: { type: "string", default: "0.1" },
    /** 終わった後も大会のデータを残す */
    keep: { type: "boolean", default: false },
  },
});

const baseUrl = values.url.replace(/\/$/, "");
const PLAYERS = Number(values.players);
const QUESTIONS = Number(values.questions);
const SECONDS = Number(values.seconds);
const GRACE = Number(values.grace);
const DROP_RATE = Number(values.drop);
const DUPLICATE_RATE = Number(values.duplicate);
const ADMIN_KEY = process.env.QUIZ_ADMIN_KEY;
if (!ADMIN_KEY) {
  console.error("環境変数 QUIZ_ADMIN_KEY に管理者キーを入れてください");
  process.exit(2);
}
// 切れた端末が締め切りまでに戻れる長さが要る
if (SECONDS < 10 || GRACE < 5) {
  console.error("--seconds は10以上、--grace は5以上にしてください");
  process.exit(2);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const between = (min, max) => min + Math.random() * (max - min);

/** サーバーに届いた（課金の対象になる）ものの数 */
const usage = { http: 0, httpByKind: {}, sockets: 0, messages: 0, pings: 0 };

function countHttp(kind) {
  usage.http += 1;
  usage.httpByKind[kind] = (usage.httpByKind[kind] ?? 0) + 1;
}

async function api(path, { method = "GET", body, admin = false, kind } = {}) {
  countHttp(kind ?? path.split("/").pop().split("?")[0]);
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      "Content-Type": "application/json",
      ...(admin ? { Authorization: `Bearer ${ADMIN_KEY}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`${method} ${path}: ${response.status} ${text.slice(0, 200)}`);
  return response.headers.get("Content-Type")?.includes("json") ? JSON.parse(text) : text;
}

/** 状態が全端末に届くまでの時間。`phase:round` → 記録 */
const deliveries = new Map();
/** 二重送信の集計。同じ回答を2回 / 違う選択肢の送り直し / そのうち最初の回答が残ったもの */
const duplicates = { same: 0, other: 0, kept: 0 };

class Device {
  constructor(index) {
    this.name = `bot-${String(index + 1).padStart(3, "0")}`;
    this.offline = false;
    this.participantId = null;
    this.socket = null;
    this.state = null;
    /** 問題の番号 → サーバーが受け付けた選択肢 */
    this.accepted = new Map();
    /** 今の問題 */
    this.turn = null;
    this.store = new Map();
  }

  async register(eventId) {
    const result = await api(`/api/events/${eventId}/participants`, {
      method: "POST",
      body: { requestId: crypto.randomUUID(), nickname: this.name, teamCode: null },
    });
    this.participantId = result.participantId;
  }

  open(eventId) {
    this.connection = connect({
      eventId,
      role: "player",
      baseUrl,
      participantId: () => this.participantId,
      storage: {
        getItem: (key) => this.store.get(key) ?? null,
        setItem: (key, value) => this.store.set(key, value),
        removeItem: (key) => this.store.delete(key),
      },
      createSocket: (url) => this.createSocket(url),
      fetch: async (url, init) => {
        if (this.offline) throw new Error("offline");
        countHttp(url.includes("/answers") ? "answers（切断中）" : "state（切断中）");
        return fetch(url, { ...init, signal: AbortSignal.timeout(15_000) });
      },
      onState: (state) => this.onState(state),
      onAnswer: (result) => this.onAnswer(result),
    });
  }

  /** 圏外でなく、WebSocketがつながっている */
  get live() {
    return !this.offline && this.socket?.isOpen() === true;
  }

  /** 回線を切れるソケット。切った後は、相手からの受信も届かなかったことにする */
  createSocket(url) {
    const listeners = { open: [], message: [], close: [] };
    const emit = (type, event) => listeners[type].forEach((listener) => listener(event));
    let real = null;
    let dead = false;
    const kill = () => {
      if (dead) return;
      dead = true;
      real?.close();
      setImmediate(() => emit("close", { code: 1006 }));
    };

    if (this.offline) {
      setTimeout(kill, 100);
    } else {
      usage.sockets += 1;
      real = new WebSocket(url);
      real.addEventListener("open", () => !dead && emit("open", {}));
      real.addEventListener("message", ({ data }) => !dead && emit("message", { data }));
      real.addEventListener("close", ({ code }) => {
        if (dead) return;
        dead = true;
        emit("close", { code });
      });
      real.addEventListener("error", () => {});
    }

    const socket = {
      addEventListener: (type, listener) => listeners[type].push(listener),
      close: () => {
        dead = true;
        real?.close();
      },
      send: (data) => {
        if (dead || real?.readyState !== WebSocket.OPEN) return;
        if (data === "ping") usage.pings += 1;
        else usage.messages += 1;
        real.send(data);
        // 同じ回答（同じanswerId）が2回届く場合
        if (this.turn?.twice && data.includes('"type":"answer"')) {
          this.turn.twice = false;
          this.turn.sentTwice = true;
          usage.messages += 1;
          real.send(data);
        }
        // 送った直後に切れ、返事が失われる場合
        if (this.turn?.loseReply && data.includes('"type":"answer"')) {
          this.turn.loseReply = false;
          this.cut(between(1000, 3000), Math.random() < 0.5);
        }
      },
      isOpen: () => !dead && real?.readyState === WebSocket.OPEN,
      kill,
    };
    this.socket = socket;
    return socket;
  }

  /** `ms`のあいだ圏外にする。`notify`なら、戻ったことを端末が知らせる（`online`イベント） */
  cut(ms, notify) {
    if (this.offline) return;
    this.offline = true;
    this.socket?.kill();
    this.cutTimer = setTimeout(() => {
      this.offline = false;
      if (notify) this.connection.wake();
    }, ms);
  }

  onState(state) {
    this.state = state;
    const round = state.question?.round ?? 0;
    const delivery = deliveries.get(`${state.phase}:${round}`);
    if (delivery && !delivery.at.has(this)) delivery.at.set(this, performance.now());

    if (state.phase === "question" && state.question && this.turn?.round !== round) {
      this.startTurn(state.question);
    }
  }

  startTurn(question) {
    const turn = {
      round: question.round,
      number: question.number,
      choice: 1 + Math.floor(Math.random() * question.choices.length),
      twice: false,
      loseReply: false,
      cutAfterAnswer: false,
      sentTwice: false,
      again: Math.random() < DUPLICATE_RATE,
      result: null,
      secondResult: null,
      answerId: null,
    };
    this.turn = turn;

    // 状態が遅れて届いた端末も、残り時間の中で答える
    const limit = Math.max(500, question.remainingMs - 3000);
    const answerIn = between(500, Math.min(8000, limit));
    setTimeout(() => {
      if (this.turn !== turn) return;
      turn.answerId = this.connection.answer(turn.round, turn.choice).answerId;
    }, answerIn);

    if (turn.again && Math.random() < 0.5) turn.twice = true;
    if (Math.random() < DROP_RATE) {
      turn.dropped = true;
      const kind = Math.random();
      if (kind < 0.25) {
        turn.loseReply = true;
      } else if (kind < 0.5 && !turn.again) {
        // 回答の後に圏外になる。締め切り・正解発表を、つなぎ直してから受け取る
        turn.cutAfterAnswer = true;
      } else {
        // 回答する前後に圏外になり、締め切りより前に戻る
        const start = between(0, answerIn + 500);
        setTimeout(() => this.cut(between(2000, 7000), Math.random() < 0.5), start);
      }
    }
  }

  onAnswer(result) {
    const turn = this.turn;
    if (!turn || result.round !== turn.round) return;
    if (result.answerId === turn.answerId) {
      turn.result = result;
      if (result.status === "accepted") this.accepted.set(turn.number, result.choice);
      if (turn.cutAfterAnswer) this.cut(between(2000, 7000), Math.random() < 0.5);
      // 押し直し。別のanswerIdで違う選択肢を送る（変更不可なので最初の回答が残る）
      if (turn.again && !turn.sentTwice && this.state?.phase === "question") {
        const other = (turn.choice % 2) + 1;
        turn.secondId = this.connection.answer(turn.round, other).answerId;
      }
    } else if (result.answerId === turn.secondId) {
      turn.secondResult = result;
    }
  }

  close() {
    clearTimeout(this.cutTimer);
    this.connection?.close();
  }
}

/** スクリーンと司会の接続。本番と同じように、回答数の配信を受け取る */
function watcher(eventId, role) {
  let messages = 0;
  const socket = new WebSocket(
    `${baseUrl.replace(/^http/, "ws")}/api/events/${eventId}/ws?role=${role}`,
  );
  usage.sockets += 1;
  socket.addEventListener("open", () => {
    if (role !== "admin") return;
    usage.messages += 1;
    socket.send(JSON.stringify({ type: "auth", key: ADMIN_KEY }));
  });
  socket.addEventListener("message", () => (messages += 1));
  const ping = setInterval(() => {
    if (socket.readyState !== WebSocket.OPEN) return;
    usage.pings += 1;
    socket.send("ping");
  }, 20_000);
  return {
    get messages() {
      return messages;
    },
    close() {
      clearInterval(ping);
      socket.close();
    },
  };
}

/** 配信の時間を測りながら、進行を操作する */
async function command(eventId, type, round, devices) {
  const phase = { open: "question", close: "closed", reveal: "reveal" }[type];
  const delivery = {
    type,
    sentAt: performance.now(),
    at: new Map(),
    connected: new Set(devices.filter((device) => device.live)),
  };
  deliveries.set(`${phase}:${round}`, delivery);
  await api(`/api/events/${eventId}/commands`, { method: "POST", body: { type }, admin: true });
  return delivery;
}

async function waitFor(condition, timeoutMs) {
  const until = performance.now() + timeoutMs;
  while (!condition()) {
    if (performance.now() > until) return false;
    await sleep(100);
  }
  return true;
}

/** 数の列の p50・p95・p99・最大（ミリ秒） */
function summary(values) {
  if (values.length === 0) return "対象なし";
  const sorted = [...values].sort((a, b) => a - b);
  const at = (q) => Math.round(sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]);
  return `p50 ${at(0.5)}ms / p95 ${at(0.95)}ms / p99 ${at(0.99)}ms / 最大 ${at(1)}ms（${values.length}件）`;
}

/** CSVの1行を値に分ける（このスクリプトの値には引用符も改行も無い） */
const parseCsv = (csv) =>
  csv
    .replace(/^\uFEFF/, "")
    .trim()
    .split("\r\n")
    .map((line) => line.split(","));

async function deleteEvent(eventId) {
  try {
    await api(`/api/events/${eventId}/data`, { method: "DELETE", admin: true });
    console.log("大会のデータを削除しました");
  } catch (error) {
    // ここで投げると、試験が失敗した元の原因が隠れる
    console.error(`大会 ${eventId} のデータを削除できませんでした: ${error.message}`);
    process.exitCode = 1;
  }
}

async function main() {
  const { eventId } = await api("/api/events", { method: "POST", admin: true, kind: "events" });
  try {
    await run(eventId);
  } finally {
    if (!values.keep) await deleteEvent(eventId);
  }
}

async function run(eventId) {
  const startedAt = new Date();
  console.log(`大会ID: ${eventId} / ${baseUrl}`);
  console.log(`端末 ${PLAYERS}台 × ${QUESTIONS}問、各問で ${DROP_RATE * 100}% の回線を切る`);

  await api(`/api/events/${eventId}/config`, {
    method: "PUT",
    admin: true,
    body: {
      title: "負荷試験",
      defaultSeconds: SECONDS,
      graceSeconds: GRACE,
      revealDelaySeconds: 0,
      tiebreak: { type: "none" },
      questions: Array.from({ length: QUESTIONS }, (_, index) => ({
        q: `負荷試験の第${index + 1}問`,
        choices: ["選択肢1", "選択肢2", "選択肢3", "選択肢4"],
        answer: (index % 4) + 1,
      })),
    },
  });

  const watchers = [watcher(eventId, "screen"), watcher(eventId, "admin")];
  const devices = Array.from({ length: PLAYERS }, (_, index) => new Device(index));
  const failures = [];
  try {
    // 受付開始の数十秒に、ばらけて登録する
    const registrations = await Promise.allSettled(
      devices.map(async (device, index) => {
        await sleep((index / PLAYERS) * 20_000);
        await device.register(eventId);
        device.open(eventId);
      }),
    );
    // 全員の登録が終わってから失敗にする。残った登録が、後片付けの後に接続を開かないように
    const rejected = registrations.find((result) => result.status === "rejected");
    if (rejected) throw rejected.reason;
    if (!(await waitFor(() => devices.every((device) => device.state?.me), 30_000))) {
      throw new Error("接続できない端末があります");
    }
    console.log("全端末の登録と接続が完了");

    // 通し番号は大会を作った直後なので、問題の番号と同じ
    for (let number = 1; number <= QUESTIONS; number += 1) {
      const opened = await command(eventId, "open", number, devices);
      // 回答がそろい、切れた端末が戻るのを待つ
      await sleep(1000);
      const answered = await waitFor(
        () =>
          devices.every(
            (device) =>
              device.turn?.round === number &&
              device.turn.result &&
              (!device.turn.secondId || device.turn.secondResult),
          ),
        (SECONDS + GRACE - 3) * 1000,
      );
      const closed = await command(eventId, "close", number, devices);
      await waitFor(() => closed.at.size === PLAYERS, 30_000);
      const revealed = await command(eventId, "reveal", number, devices);
      await waitFor(() => revealed.at.size === PLAYERS, 30_000);

      const turns = devices.map((device) => (device.turn?.round === number ? device.turn : null));
      for (const turn of turns) {
        if (turn?.sentTwice) duplicates.same += 1;
        if (turn?.secondId) {
          duplicates.other += 1;
          const second = turn.secondResult;
          if (second?.status === "already" && second.choice === turn.choice) duplicates.kept += 1;
        }
      }
      const accepted = turns.filter((turn) => turn?.result?.status === "accepted").length;
      console.log(
        `第${number}問: 受付 ${accepted}/${PLAYERS}` +
          ` / 切断 ${turns.filter((turn) => turn?.dropped).length}` +
          ` / 出題の配信 ${opened.at.size} / 締切 ${closed.at.size} / 発表 ${revealed.at.size}` +
          (answered ? "" : " / 返事の無い端末あり"),
      );
    }

    // ---- 照合 ----
    const rows = parseCsv(await api(`/api/events/${eventId}/export?kind=answers`, { admin: true }));
    const recorded = new Map(rows.slice(1).map((row) => [row[0], row.slice(2)]));
    let sent = 0;
    let stored = 0;
    let mismatched = 0;
    for (const device of devices) {
      const row = recorded.get(device.name) ?? [];
      for (let index = 0; index < QUESTIONS; index += 1) {
        sent += 1;
        if (row[index]) stored += 1;
        const expected = device.accepted.get(index + 1);
        if (!expected || row[index] !== `選択肢${expected}`) mismatched += 1;
      }
    }
    if (recorded.size !== PLAYERS) failures.push(`参加者が ${recorded.size} 人（期待 ${PLAYERS}）`);
    if (stored !== sent) failures.push(`送った ${sent} 件に対して記録は ${stored} 件`);
    if (mismatched > 0) failures.push(`受け付けた内容と記録が違う・返事が無いもの ${mismatched} 件`);

    console.log("\n== 取りこぼし ==");
    console.log(`送った回答 ${sent} 件 / 記録された回答 ${stored} 件 / 不一致 ${mismatched} 件`);
  } finally {
    for (const device of devices) device.close();
    for (const item of watchers) item.close();
  }

  // ---- 二重送信 ----
  console.log("\n== 二重送信 ==");
  console.log(
    `同じ回答を2回送った: ${duplicates.same} 件 / 違う選択肢を送り直した: ${duplicates.other} 件` +
      `（うち「already」で最初の回答が残った: ${duplicates.kept} 件）`,
  );
  if (duplicates.other !== duplicates.kept) failures.push("送り直した回答で記録が変わった端末があります");

  console.log("\n== 状態の更新が届くまで（操作を送ってから） ==");
  for (const [type, label] of [["open", "出題"], ["close", "締め切り"], ["reveal", "正解発表"]]) {
    const connected = [];
    const cut = [];
    let missing = 0;
    for (const delivery of deliveries.values()) {
      if (delivery.type !== type) continue;
      missing += PLAYERS - delivery.at.size;
      for (const [device, at] of delivery.at) {
        (delivery.connected.has(device) ? connected : cut).push(at - delivery.sentAt);
      }
    }
    console.log(`${label}（接続中の端末）: ${summary(connected)}`);
    console.log(`${label}（その時点で切れていた端末）: ${summary(cut)}`);
    if (missing > 0) console.log(`${label}: 次の操作までに届かなかった ${missing}件`);
  }

  // 受信メッセージは20件で1リクエスト。`ping`は自動応答だが、数える側に含めておく
  const durable = usage.http + usage.sockets + Math.ceil((usage.messages + usage.pings) / 20);
  const minutes = (Date.now() - startedAt.getTime()) / 60_000;
  console.log("\n== 使用量（送った側の数え） ==");
  console.log(`期間: ${startedAt.toISOString()} 〜 ${new Date().toISOString()}（${minutes.toFixed(1)}分）`);
  console.log(`HTTP ${usage.http} 件 ${JSON.stringify(usage.httpByKind)}`);
  console.log(`WebSocketの接続 ${usage.sockets} 件 / メッセージ ${usage.messages} 件 / ping ${usage.pings} 件`);
  console.log(`Workersのリクエスト（HTTP＋接続）: ${usage.http + usage.sockets} 件`);
  console.log(`Durable Objectsのリクエスト換算（アラームを除く）: ${durable} 件`);
  console.log(`スクリーン・司会が受け取ったメッセージ: ${watchers.map((item) => item.messages).join("・")}`);

  if (failures.length > 0) {
    console.error(`\n失敗:\n- ${failures.join("\n- ")}`);
    process.exitCode = 1;
  } else {
    console.log("\n成功: 取りこぼしはありません");
  }
}

await main();
