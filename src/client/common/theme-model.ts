/** カラーテーマとライト／ダークの判定（#134）。DOMを使う反映は `theme.ts`。 */
import type { ThemeId } from "../../shared/protocol.js";
import type { KeyValueStore } from "./connection.js";

export type ColorMode = "auto" | "light" | "dark";

export const THEME_KEY = "quiz-live:theme";
export const MODE_KEY = "quiz-live:mode";

export const THEME_LABELS: Record<ThemeId, string> = {
  navy: "ネイビー",
  sunset: "サンセット",
  forest: "フォレスト",
  ocean: "オーシャン",
  wine: "ワイン",
  white: "ホワイト",
};

export const MODE_LABELS: Record<ColorMode, string> = {
  auto: "自動（端末の設定）",
  light: "ライト",
  dark: "ダーク",
};

export const MODE_ICONS: Record<ColorMode, string> = { auto: "◐", light: "☀", dark: "☾" };

/** 押すたびに 自動 → ライト → ダーク → 自動 の順に進める */
export const nextMode = (mode: ColorMode): ColorMode =>
  mode === "auto" ? "light" : mode === "light" ? "dark" : "auto";

export function readMode(store: KeyValueStore | null): ColorMode {
  try {
    const saved = store?.getItem(MODE_KEY);
    return saved === "light" || saved === "dark" ? saved : "auto";
  } catch {
    return "auto";
  }
}

/** 実際に使う色。自動は端末の設定に合わせ、設定が無ければ今までどおり暗い色 */
export const schemeFor = (mode: ColorMode, prefersLight: boolean): "light" | "dark" =>
  mode === "auto" ? (prefersLight ? "light" : "dark") : mode;
