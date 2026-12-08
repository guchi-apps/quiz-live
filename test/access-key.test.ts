import { describe, expect, it } from "vitest";
import { adminStore } from "../src/client/admin/model";
import { CLOSE_UNAUTHORIZED, type AdminState } from "../src/shared/protocol";
import { ADMIN_KEY, config, create, request, socket, state, upload } from "./helpers";

const KEY = "helper-key-1";

const send = (
  path: string,
  key: string,
  { method = "GET", body, ip }: { method?: string; body?: unknown; ip?: string } = {},
) =>
  request(`/api/events/${path}`, {
    method,
    headers: { Authorization: `Bearer ${key}`, ...(ip ? { "CF-Connecting-IP": ip } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

const setKey = (eventId: string, accessKey: unknown, key = ADMIN_KEY) =>
  send(`${eventId}/access-key`, key, { method: "PUT", body: { accessKey } });

const open = (eventId: string, key: string, ip?: string) =>
  send(`${eventId}/state?role=admin`, key, { ip });

describe("アクセスキー", () => {
  it("決めた大会は、アクセスキーで開いて操作できる", async () => {
    await create("ak-use");
    expect((await open("ak-use", KEY)).status).toBe(401);
    expect(await state<AdminState>("ak-use", "admin")).toMatchObject({
      hasAccessKey: false,
      canSetAccessKey: true,
    });

    expect((await setKey("ak-use", KEY)).status).toBe(200);
    const response = await open("ak-use", KEY);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ hasAccessKey: true, canSetAccessKey: false });
    expect(
      (await send("ak-use/config", KEY, { method: "PUT", body: config() })).status,
    ).toBe(200);
    expect(
      (await send("ak-use/commands", KEY, { method: "POST", body: { type: "open" } })).status,
    ).toBe(200);
    expect((await send("ak-use/export?kind=ranking", KEY)).status).toBe(200);
    // 管理キーは引き続き使える
    expect((await open("ak-use", ADMIN_KEY)).status).toBe(200);
  });

  it("別の大会には使えず、作成と変更もできない", async () => {
    await create("ak-own");
    await create("ak-other");
    await setKey("ak-own", KEY);
    expect((await open("ak-other", KEY)).status).toBe(401);
    expect((await setKey("ak-own", "another-key", KEY)).status).toBe(401);
    expect(
      (await request("/api/events", { method: "POST", headers: { Authorization: `Bearer ${KEY}` } }))
        .status,
    ).toBe(401);
  });

  it("短いキーと半角でないキーは断る。無い大会には決められない", async () => {
    await create("ak-format");
    for (const bad of ["abc", "a".repeat(65), "with space 1", "あいうえおかきく", 12345678]) {
      expect((await setKey("ak-format", bad)).status).toBe(400);
    }
    expect((await setKey("ak-format", "test")).status).toBe(200);
    expect((await open("ak-format", "test")).status).toBe(200);
    expect((await setKey("ak-missing", KEY)).status).toBe(404);
    expect((await open("ak-missing", KEY)).status).toBe(404);
  });

  it("変えると、古いキーの接続は閉じ、管理キーの接続は残る", async () => {
    await upload("ak-change", config());
    await setKey("ak-change", KEY);
    const helper = await socket("ak-change", "admin");
    const owner = await socket("ak-change", "admin");
    helper.send({ type: "auth", key: KEY });
    owner.send({ type: "auth", key: ADMIN_KEY });
    expect(await helper.nextState<AdminState>()).toMatchObject({ canSetAccessKey: false });
    await owner.nextState();
    const closed = new Promise<number>((resolve) =>
      helper.ws.addEventListener("close", (event) => resolve(event.code)),
    );

    await setKey("ak-change", "new-helper-key");
    expect(await closed).toBe(CLOSE_UNAUTHORIZED);
    expect((await open("ak-change", KEY)).status).toBe(401);
    expect((await open("ak-change", "new-helper-key")).status).toBe(200);
    await owner.nextState<AdminState>((next) => next.canSetAccessKey);
    owner.close();
  });

  it("同じIPから続けて間違えると止まる。管理キーと別のIPは通る", async () => {
    await create("ak-limit");
    await setKey("ak-limit", KEY);
    for (let i = 0; i < 10; i++) {
      expect((await open("ak-limit", "wrong-key-00", "10.0.0.1")).status).toBe(401);
    }
    expect((await open("ak-limit", KEY, "10.0.0.1")).status).toBe(429);
    expect((await open("ak-limit", KEY, "10.0.0.2")).status).toBe(200);
    expect((await open("ak-limit", ADMIN_KEY, "10.0.0.1")).status).toBe(200);
  });

  it("全体のリセットとデータの削除で、失敗の記録も消す", async () => {
    await upload("ak-wipe", config());
    await setKey("ak-wipe", KEY);
    const wipes = [
      () => send("ak-wipe/commands", ADMIN_KEY, { method: "POST", body: { type: "resetAll" } }),
      () => send("ak-wipe/data", ADMIN_KEY, { method: "DELETE" }),
    ];
    for (const wipe of wipes) {
      for (let i = 0; i < 10; i++) await open("ak-wipe", "wrong-key-00", "10.0.2.1");
      expect((await open("ak-wipe", KEY, "10.0.2.1")).status).toBe(429);
      expect((await wipe()).status).toBe(200);
      expect((await open("ak-wipe", KEY, "10.0.2.1")).status).toBe(200);
    }
  });

  it("入れた画面の通行証は、同じIPの他人が間違え続けても通り、キーを変えると使えない", async () => {
    await upload("ak-pass", config());
    await setKey("ak-pass", KEY);
    const entered = (await (await open("ak-pass", KEY, "10.0.1.1")).json()) as AdminState;
    const pass = entered.accessPass!;
    expect(pass.length).toBeGreaterThan(64);
    expect((await state<AdminState>("ak-pass", "admin")).accessPass).toBeNull();

    for (let i = 0; i < 10; i++) await open("ak-pass", "wrong-key-00", "10.0.1.1");
    const command = { method: "POST", body: { type: "open" }, ip: "10.0.1.1" };
    expect((await send("ak-pass/commands", pass, command)).status).toBe(200);
    const connection = await socket("ak-pass", "admin");
    connection.send({ type: "auth", key: pass });
    expect(await connection.nextState<AdminState>()).toMatchObject({ canSetAccessKey: false });
    connection.close();

    await setKey("ak-pass", "new-helper-key");
    expect((await open("ak-pass", pass)).status).toBe(401);
  });

  it("端末では大会ごとに覚え、通らないキーだけを消す", () => {
    const items = new Map<string, string>();
    const store = adminStore({
      getItem: (key) => items.get(key) ?? null,
      setItem: (key, value) => void items.set(key, value),
      removeItem: (key) => void items.delete(key),
    });
    store.saveKey("owner");
    expect(store.keyFor("a")).toBe("owner");

    store.saveKeyFor("a", KEY);
    store.remember("a");
    expect(store.keyFor("a")).toBe(KEY);
    store.rejectKeyFor("a");
    expect(store.keyFor("a")).toBe("owner");

    store.saveKeyFor("a", KEY);
    for (const id of ["b", "c", "d", "e", "f"]) store.remember(id);
    // 一覧から外れた大会のキーは残さない
    expect(store.keyFor("a")).toBe("owner");

    store.saveKeyFor("f", KEY);
    store.forgetKeys();
    expect(store.keyFor("f")).toBeNull();
    expect(store.hasSavedKey()).toBe(false);
  });

  it("最後に開いた大会は、キーが残っている間だけ戻り先になる", () => {
    const store = adminStore(null);
    expect(store.lastOpened()).toBeNull();

    store.saveKeyFor("a", "pass-a");
    store.setLastOpened("a");
    expect(store.lastOpened()).toBe("a");

    // 大会を切り替えると戻らない
    store.clearLastOpened();
    expect(store.lastOpened()).toBeNull();

    // キーが通らなかった大会には戻らない
    store.setLastOpened("a");
    store.rejectKeyFor("a");
    expect(store.lastOpened()).toBeNull();

    // 管理キーで開ける大会は戻れる。保存したキーを消すと戻らない
    store.saveKey("admin");
    store.setLastOpened("b");
    expect(store.lastOpened()).toBe("b");
    store.forgetKeys();
    expect(store.lastOpened()).toBeNull();
  });
});
