import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { isAvailable } from "../src/client/admin/model";
import { MODE_KEY, nextMode, readMode, schemeFor } from "../src/client/common/theme-model";
import { parseCommand } from "../src/server/input";
import type { AdminState } from "../src/shared/protocol";
import { command, run, setup, socket, state, stubOf } from "./helpers";

describe("カラーテーマ（#134）", () => {
  it("既定はネイビーで、司会が変えると全画面の状態に載る", async () => {
    await setup("theme-set");
    for (const role of ["player", "screen", "admin"] as const) {
      expect((await state("theme-set", role)).theme).toBe("navy");
    }
    await run("theme-set", { type: "theme", theme: "sunset" });
    for (const role of ["player", "screen", "admin"] as const) {
      expect((await state("theme-set", role)).theme).toBe("sunset");
    }
  });

  it("出題中でも変えられ、進行は変わらない", async () => {
    await setup("theme-live");
    await run("theme-live", { type: "open" }, { type: "theme", theme: "white" });
    const current = await state("theme-live", "screen");
    expect(current.phase).toBe("question");
    expect(current.theme).toBe("white");
  });

  it("変えるとつながっている画面へ配る", async () => {
    const participantId = await setup("theme-push");
    const player = await socket("theme-push", "player");
    player.send({ type: "hello", participantId });
    await player.nextState();
    await run("theme-push", { type: "theme", theme: "ocean" });
    expect((await player.nextState((next) => next.theme === "ocean")).theme).toBe("ocean");
    player.close();
  });

  it("既定に戻すと保存を消す（前の版へ戻したときと同じ見た目になるように）", async () => {
    await setup("theme-reset");
    await run("theme-reset", { type: "theme", theme: "forest" }, { type: "theme", theme: "navy" });
    const saved = await runInDurableObject(stubOf("theme-reset"), (_instance, ctx) =>
      ctx.storage.kv.get("theme"),
    );
    expect(saved).toBeUndefined();
    expect((await state("theme-reset", "admin")).theme).toBe("navy");
  });

  it("知らないテーマは断る", async () => {
    await setup("theme-bad");
    const response = await command("theme-bad", { type: "theme", theme: "pink" } as never);
    expect(response.status).toBe(400);
    expect((await state("theme-bad", "admin")).theme).toBe("navy");
    expect(parseCommand({ type: "theme" })).toBeNull();
    expect(parseCommand({ type: "theme", theme: "wine" })).toEqual({ type: "theme", theme: "wine" });
  });

  it("司会画面ではどの段階でも押せる", () => {
    expect(isAvailable("theme", { phase: "question" } as AdminState)).toBe(true);
  });
});

describe("ライト／ダーク（#134）", () => {
  const storeWith = (value: string | null) => ({
    getItem: (key: string) => (key === MODE_KEY ? value : null),
    setItem: () => {},
    removeItem: () => {},
  });

  it("自動→ライト→ダーク→自動の順に切り替わる", () => {
    expect(nextMode("auto")).toBe("light");
    expect(nextMode("light")).toBe("dark");
    expect(nextMode("dark")).toBe("auto");
  });

  it("保存が無い・壊れている・読めないときは自動", () => {
    expect(readMode(storeWith(null))).toBe("auto");
    expect(readMode(storeWith("purple"))).toBe("auto");
    expect(readMode(storeWith("dark"))).toBe("dark");
    expect(readMode(null)).toBe("auto");
    const broken = { ...storeWith(null), getItem: () => { throw new Error("blocked"); } };
    expect(readMode(broken)).toBe("auto");
  });

  it("自動は端末の設定に合わせ、選んだときはそれに従う", () => {
    expect(schemeFor("auto", true)).toBe("light");
    expect(schemeFor("auto", false)).toBe("dark");
    expect(schemeFor("light", false)).toBe("light");
    expect(schemeFor("dark", true)).toBe("dark");
  });
});
