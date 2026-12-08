import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { identityStore, parseJoinPath, type CookieJar } from "../src/client/player/identity";
import type { AdminState, JoinResult, PlayerState } from "../src/shared/protocol";
import { config, create, request, run, socket, state, stubOf, upload } from "./helpers";

const teams = [
  { code: "red-7f3k", name: "赤組", color: "#ff0000" },
  { code: "blue-9q2m", name: "青組", color: "#0000ff" },
];

let requests = 0;

async function post(eventId: string, action: "participants" | "recover", body: unknown, ip = "") {
  const response = await request(`/api/events/${eventId}/${action}`, {
    method: "POST",
    headers: ip ? { "CF-Connecting-IP": ip } : {},
    body: JSON.stringify(body),
  });
  return {
    status: response.status,
    cookie: response.headers.get("Set-Cookie"),
    result: (await response.json()) as JoinResult,
  };
}

const register = (
  eventId: string,
  nickname: string,
  teamCode: string | null = null,
  requestId = `request-${String((requests += 1)).padStart(12, "0")}`,
) => post(eventId, "participants", { requestId, nickname, teamCode });

async function joined(eventId: string, nickname: string, teamCode: string | null = null) {
  const { result } = await register(eventId, nickname, teamCode);
  if (!result.ok) throw new Error(result.error);
  return result;
}

const meOf = async (eventId: string, participantId: string) =>
  (await state<PlayerState>(eventId, "player", participantId)).me;

/** 違う復帰コードを作る */
const wrong = (code: string, offset = 1) =>
  String((Number(code) + offset) % 1_000_000).padStart(6, "0");

describe("参加登録", () => {
  it("登録すると参加者IDと6桁の復帰コードが出て、同じ参加者として表示される", async () => {
    await upload("join", config());
    const { status, cookie, result } = await register("join", "  はなこ　 ");
    expect(status).toBe(200);
    if (!result.ok) throw new Error(result.error);

    expect(result.nickname).toBe("はなこ");
    expect(result.recoveryCode).toMatch(/^\d{6}$/);
    expect(cookie).toBe(
      `ql_join=${result.participantId}.${result.recoveryCode}; Path=/e/join; Max-Age=31536000; Secure; SameSite=Lax`,
    );
    expect((await meOf("join", result.participantId))?.nickname).toBe("はなこ");
    expect((await state<AdminState>("join", "admin")).participantCount).toBe(1);

    // 再読み込み（接続し直して同じIDを名乗る）
    const player = await socket("join", "player");
    player.send({ type: "hello", participantId: result.participantId });
    expect((await player.nextState<PlayerState>()).me?.nickname).toBe("はなこ");
    player.close();
  });

  it("ニックネームは1〜16文字で、制御文字は使えない", async () => {
    await upload("nickname", config());
    for (const nickname of ["", "   ", "あ".repeat(17), "a\nb", "a\u0000", 5]) {
      expect((await register("nickname", nickname as string)).status).toBe(400);
    }
    expect((await register("nickname", "あ".repeat(16))).status).toBe(200);
    // 絵文字は1文字と数える。同じ名前でも登録できる
    expect((await register("nickname", "🎉".repeat(16))).status).toBe(200);
    expect((await register("nickname", "🎉".repeat(16))).status).toBe(200);
  });

  it("設定を読み込むまでは登録できない", async () => {
    await create("not-ready");
    const { status, result } = await register("not-ready", "はなこ");
    expect(status).toBe(409);
    expect(result.ok).toBe(false);
  });

  it("応答が届かず送り直しても、参加者は増えない", async () => {
    await upload("retry", config());
    const first = await register("retry", "はなこ", null, "same-request-id-0001");
    const second = await register("retry", "はなこ", null, "same-request-id-0001");
    if (!first.result.ok || !second.result.ok) throw new Error("登録できない");

    expect(second.result.participantId).toBe(first.result.participantId);
    expect((await state("retry", "screen")).participantCount).toBe(1);
    // 届いた方の復帰コードで戻れる
    const { status } = await post("retry", "recover", {
      nickname: "はなこ",
      code: second.result.recoveryCode,
    });
    expect(status).toBe(200);
  });
});

describe("チーム戦", () => {
  it("チームのURLから登録すると、そのチームに所属する", async () => {
    await upload("team", config({ mode: "team", teams }));
    const { participantId } = await joined("team", "はなこ", "blue-9q2m");
    expect((await meOf("team", participantId))?.team).toEqual({ name: "青組", color: "#0000ff" });
  });

  it("チームなし・知らないチームのURLからは登録できない", async () => {
    await upload("team-none", config({ mode: "team", teams }));
    for (const teamCode of [null, "green"]) {
      const { status, result } = await register("team-none", "はなこ", teamCode);
      expect(status).toBe(409);
      expect(result).toEqual({ ok: false, error: "チームのQRコードを読み取ってください" });
    }
    expect((await state("team-none", "screen")).participantCount).toBe(0);
  });

  it("個人戦では、URLのチームコードを使わない", async () => {
    await upload("solo", config());
    const { participantId } = await joined("solo", "はなこ", "red-7f3k");
    expect((await meOf("solo", participantId))?.team).toBeNull();
  });
});

describe("復帰コードで戻る", () => {
  it("ニックネームと復帰コードで同じ参加者に戻れる。違うコードでは戻れない", async () => {
    await upload("recover", config());
    const me = await joined("recover", "はなこ");

    const miss = await post("recover", "recover", {
      nickname: "はなこ",
      code: wrong(me.recoveryCode),
    });
    expect(miss.status).toBe(404);
    expect(miss.cookie).toBeNull();

    // 全角の数字でも通る
    const fullWidth = me.recoveryCode.replace(/\d/g, (digit) =>
      String.fromCharCode(digit.charCodeAt(0) + 0xfee0),
    );
    const hit = await post("recover", "recover", { nickname: " はなこ ", code: fullWidth });
    expect(hit.status).toBe(200);
    expect(hit.result).toMatchObject({ participantId: me.participantId });
    expect(hit.cookie).toContain(`ql_recover=${me.participantId}.${me.recoveryCode};`);
  });

  it("同じニックネームには同じ復帰コードを出さず、復帰コードはそのまま保存しない", async () => {
    await upload("codes", config());
    const people = [];
    for (let i = 0; i < 30; i += 1) people.push(await joined("codes", "たろう"));
    expect(new Set(people.map((person) => person.recoveryCode)).size).toBe(30);

    const stored = await runInDurableObject(stubOf("codes"), (_instance, ctx) =>
      ctx.storage.sql.exec("SELECT * FROM participants").toArray(),
    );
    for (const row of stored) expect(row.recovery_hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("同じIPとニックネームの失敗は1分に5回まで。ほかの人は巻き込まない", async () => {
    await upload("limit", config());
    const hanako = await joined("limit", "はなこ");
    const jiro = await joined("limit", "じろう");
    const attempt = (nickname: string, code: string, ip = "203.0.113.1") =>
      post("limit", "recover", { nickname, code }, ip);

    for (let i = 1; i <= 5; i += 1) {
      expect((await attempt("はなこ", wrong(hanako.recoveryCode, i))).status).toBe(404);
    }
    // 上限の後は、正しいコードでも通さない
    expect((await attempt("はなこ", hanako.recoveryCode)).status).toBe(429);
    expect((await attempt("じろう", jiro.recoveryCode)).status).toBe(200);
    expect((await attempt("はなこ", hanako.recoveryCode, "203.0.113.2")).status).toBe(200);

    // IPアドレスはそのまま残さない
    const rows = await runInDurableObject(stubOf("limit"), (_instance, ctx) =>
      ctx.storage.sql.exec("SELECT * FROM recovery_failures").toArray(),
    );
    expect(JSON.stringify(rows)).not.toContain("203.0.113");

    // 1分が過ぎれば戻れる
    await runInDurableObject(stubOf("limit"), (_instance, ctx) => {
      ctx.storage.sql.exec("UPDATE recovery_failures SET failed_at = failed_at - 60000");
    });
    expect((await attempt("はなこ", hanako.recoveryCode)).status).toBe(200);
  });

  it("ニックネームを変えて試しても、同じIPの失敗は1分に30回まで", async () => {
    await upload("limit-ip", config());
    const attempt = (i: number) =>
      post("limit-ip", "recover", { nickname: `名前${i}`, code: "000000" }, "203.0.113.9");
    for (let i = 0; i < 30; i += 1) expect((await attempt(i)).status).toBe(404);
    expect((await attempt(30)).status).toBe(429);
  });
});

describe("全体のリセット", () => {
  it("参加者IDが無効になり、同じ送信IDでも新しく登録される", async () => {
    await upload("reset", config());
    const first = await register("reset", "はなこ", null, "same-request-id-0002");
    if (!first.result.ok) throw new Error("登録できない");
    await run("reset", { type: "resetAll" });

    expect(await meOf("reset", first.result.participantId)).toBeNull();
    const second = await register("reset", "はなこ", null, "same-request-id-0002");
    if (!second.result.ok) throw new Error("登録できない");
    expect(second.result.participantId).not.toBe(first.result.participantId);
  });
});

describe("参加者が残ったままの設定の差し替え", () => {
  it("所属が合わない設定は断り、合う設定は読み込める", async () => {
    const teamConfig = (list: typeof teams) => config({ mode: "team", teams: list });
    await upload("swap-team", teamConfig(teams));
    await joined("swap-team", "はなこ", "red-7f3k");

    expect((await upload("swap-team", config())).status).toBe(409);
    const renamed = [{ ...teams[0]!, code: "green" }, teams[1]!];
    expect((await upload("swap-team", teamConfig(renamed))).status).toBe(409);
    // 参加者のいるチームが残っていればよい
    const kept = [teams[0]!, { ...teams[1]!, code: "green" }];
    expect((await upload("swap-team", teamConfig(kept))).status).toBe(200);

    await run("swap-team", { type: "resetAll" });
    expect((await upload("swap-team", config())).status).toBe(200);

    await joined("swap-team", "じろう");
    expect((await upload("swap-team", teamConfig(teams))).status).toBe(409);
  });
});

describe("端末への保存", () => {
  const identity = { participantId: "11111111-2222-3333-4444-555555555555", recoveryCode: "000042" };

  function browser() {
    const cookies = new Map<string, string>();
    const items = new Map<string, string>();
    let writes = 0;
    const jar: CookieJar = {
      read: () => [...cookies].map(([name, value]) => `${name}=${value}`).join("; "),
      write: (cookie) => {
        writes += 1;
        const [name, value] = cookie.split(";")[0]!.split("=") as [string, string];
        if (value) cookies.set(name, value);
        else cookies.delete(name);
      },
    };
    const storage = {
      getItem: (key: string) => items.get(key) ?? null,
      setItem: (key: string, value: string) => void items.set(key, value),
      removeItem: (key: string) => void items.delete(key),
    };
    return { cookies, items, writes: () => writes, store: identityStore("demo", jar, storage) };
  }

  it("Cookieを消してもlocalStorageから、逆の場合はCookieから戻る", () => {
    const { cookies, items, store } = browser();
    store.save(identity);

    cookies.clear();
    expect(store.load()).toEqual(identity);
    expect(cookies.get("ql_demo")).toBeDefined();

    items.clear();
    expect(store.load()).toEqual(identity);
    expect(items.size).toBe(1);

    store.clear();
    expect(store.load()).toBeNull();
  });

  it("サーバーが発行したCookieは書き直さない", () => {
    const { cookies, writes, store } = browser();
    cookies.set("ql_demo", `${identity.participantId}.${identity.recoveryCode}`);
    expect(store.load()).toEqual(identity);
    expect(writes()).toBe(0);
  });

  it("無効になったIDの保存は消すが、別のタブで登録し直した保存は残す", () => {
    const { store } = browser();
    const renewed = { ...identity, participantId: "99999999-2222-3333-4444-555555555555" };

    store.save(renewed);
    expect(store.discard(identity.participantId)).toEqual(renewed);
    expect(store.load()).toEqual(renewed);

    expect(store.discard(renewed.participantId)).toBeNull();
    expect(store.load()).toBeNull();
  });

  it("参加URLから大会IDとチームコードを読む", () => {
    expect(parseJoinPath("/e/demo")).toEqual({ eventId: "demo", teamCode: null });
    expect(parseJoinPath("/e/demo/t/red-7f3k")).toEqual({ eventId: "demo", teamCode: "red-7f3k" });
    expect(parseJoinPath("/player/")).toBeNull();
    expect(parseJoinPath("/e/Bad_ID")).toBeNull();
  });
});
