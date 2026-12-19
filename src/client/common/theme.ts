/**
 * カラーテーマ（大会ごと）とライト／ダーク（端末ごと）を画面へ反映する（#134）。
 * 色そのものは `public/theme.css`。描画前の反映は `public/theme-boot.js` が行い、保存の名前はそちらと揃える。
 */
import { DEFAULT_THEME, isThemeId, type ThemeId } from "../../shared/protocol.js";
import type { KeyValueStore } from "./connection.js";
import {
  MODE_ICONS,
  MODE_KEY,
  MODE_LABELS,
  nextMode,
  readMode,
  schemeFor,
  THEME_KEY,
  type ColorMode,
} from "./theme-model.js";

/** ブラウザの枠（アドレスバーなど）の色を、今の画面の帯の色に合わせる */
function syncThemeColor() {
  const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
  const panel = getComputedStyle(document.documentElement).getPropertyValue("--t-panel").trim();
  if (meta && panel) meta.content = panel;
}

function save(store: KeyValueStore | null, key: string, value: string | null) {
  try {
    if (value === null) store?.removeItem(key);
    else store?.setItem(key, value);
  } catch {
    // 保存できなくても表示は切り替える
  }
}

/** 大会のテーマを付ける。次に開いたときのちらつきを防ぐため、前回のテーマとして覚える */
export function applyTheme(theme: ThemeId | undefined, store: KeyValueStore | null) {
  const id = isThemeId(theme) ? theme : DEFAULT_THEME;
  const root = document.documentElement;
  if (id === DEFAULT_THEME) delete root.dataset.theme;
  else root.dataset.theme = id;
  syncThemeColor();
  if (theme === undefined) return;
  save(store, THEME_KEY, id === DEFAULT_THEME ? null : id);
}

/**
 * ライト／ダークを押すたびに切り替えるボタンを付ける（司会）。`withLabel`なら記号の横に今の値を出す。
 * 押した直後は、記号だけでは分かりにくいので、今の値を画面の上に少しの間出す。
 */
export function setupColorMode(
  button: HTMLButtonElement,
  store: KeyValueStore | null,
  { withLabel = false } = {},
) {
  const media = matchMedia("(prefers-color-scheme: light)");
  let mode = readMode(store);
  let hint: HTMLElement | null = null;
  let hintTimer = 0;

  const apply = () => {
    document.documentElement.dataset.scheme = schemeFor(mode, media.matches);
    const label = `画面の表示: ${MODE_LABELS[mode]}`;
    button.textContent = withLabel ? `${MODE_ICONS[mode]} ${mode === "auto" ? "自動" : MODE_LABELS[mode]}` : MODE_ICONS[mode];
    button.setAttribute("aria-label", label);
    button.title = `${label}（押すと切り替え）`;
    syncThemeColor();
  };

  button.addEventListener("click", () => {
    mode = nextMode(mode);
    save(store, MODE_KEY, mode === "auto" ? null : mode);
    apply();
    if (!hint) {
      hint = document.createElement("div");
      hint.className = "mode-hint";
      hint.setAttribute("role", "status");
      document.body.append(hint);
    }
    hint.textContent = `画面の表示: ${MODE_LABELS[mode]}`;
    hint.hidden = false;
    clearTimeout(hintTimer);
    hintTimer = window.setTimeout(() => {
      if (hint) hint.hidden = true;
    }, 1800);
  });
  media.addEventListener("change", apply);
  apply();
}

/** ライト／ダークを3つのボタン（`data-mode`）から選ぶ（参加者の設定。#287） */
export function setupColorModeChoices(group: HTMLElement, store: KeyValueStore | null) {
  const media = matchMedia("(prefers-color-scheme: light)");
  const buttons = group.querySelectorAll<HTMLButtonElement>("[data-mode]");
  let mode = readMode(store);

  const apply = () => {
    document.documentElement.dataset.scheme = schemeFor(mode, media.matches);
    for (const button of buttons) button.setAttribute("aria-pressed", String(button.dataset.mode === mode));
    syncThemeColor();
  };

  for (const button of buttons) {
    button.addEventListener("click", () => {
      mode = button.dataset.mode as ColorMode;
      save(store, MODE_KEY, mode === "auto" ? null : mode);
      apply();
    });
  }
  media.addEventListener("change", apply);
  apply();
}
