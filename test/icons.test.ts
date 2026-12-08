/// <reference types="vite/client" />
import { describe, expect, it } from "vitest";
import adminManifest from "../public/admin.webmanifest?raw";
import playerManifest from "../public/player.webmanifest?raw";

const pages = import.meta.glob<string>("../public/**/*.html", {
  query: "?raw",
  import: "default",
  eager: true,
});

// 中身は読まず、置いてあるファイルの一覧だけを使う
const files = Object.keys(
  import.meta.glob(["../public/favicon.ico", "../public/*.webmanifest", "../public/icons/*"]),
).map((path) => path.replace("../public", ""));

describe("アイコンとmanifest", () => {
  it("すべての画面がアイコンを指定し、指す先がある", () => {
    expect(Object.keys(pages).length).toBeGreaterThan(0);
    for (const [path, html] of Object.entries(pages)) {
      const links = [
        ...html.matchAll(/<link rel="(?:icon|apple-touch-icon|manifest)" href="([^"]*)"/g),
      ].map((match) => match[1]);
      expect(links, path).toContain("/icons/icon.svg");
      for (const link of links) expect(files, path).toContain(link);
    }
  });

  it("manifestのアイコンがある", () => {
    for (const text of [playerManifest, adminManifest]) {
      const { icons } = JSON.parse(text) as { icons: { src: string }[] };
      for (const { src } of icons) expect(files).toContain(src);
    }
  });

  // 指定すると、ホーム画面から開いたときに大会IDが失われる
  it("参加者用は起動URLを固定しない", () => {
    expect(JSON.parse(playerManifest)).not.toHaveProperty("start_url");
    expect(JSON.parse(adminManifest)).toMatchObject({ start_url: "/admin/" });
  });
});
