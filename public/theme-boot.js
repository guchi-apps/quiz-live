// 読み込み直後のちらつきを防ぐため、描画前に前回のテーマとライト／ダークを<html>へ付ける（#134）。
// 接続後の切り替えは src/client/common/theme.ts が行う。保存の名前はそちらと揃える。
// ライト／ダークは<html data-modes>のページ（参加者・司会）だけ。スクリーンは大会のテーマの色そのまま。
(() => {
  const root = document.documentElement;
  let theme = null;
  let mode = null;
  try {
    theme = localStorage.getItem("quiz-live:theme");
    mode = localStorage.getItem("quiz-live:mode");
  } catch {
    // 使えない環境では既定のまま
  }
  if (theme && /^[a-z]+$/.test(theme)) root.dataset.theme = theme;
  if (!root.hasAttribute("data-modes")) return;
  const dark = mode === "dark" || (mode !== "light" && !matchMedia("(prefers-color-scheme: light)").matches);
  root.dataset.scheme = dark ? "dark" : "light";
})();
