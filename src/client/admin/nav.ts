/** 司会用画面と設定の入力ページで共通の、スマホのメニューの開閉 */
export function setupMenu(): () => void {
  const button = document.getElementById("menu-button")!;
  const menu = document.getElementById("menu")!;
  const set = (open: boolean) => {
    menu.classList.toggle("open", open);
    button.setAttribute("aria-expanded", String(open));
  };
  button.addEventListener("click", () => {
    set(true);
    menu.querySelector<HTMLElement>("[aria-current]")?.focus();
  });
  // 項目か、暗くした背景を押したら閉じる
  menu.addEventListener("click", (event) => {
    if (event.target === menu || (event.target as Element).closest("a, button")) set(false);
  });
  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || !menu.classList.contains("open")) return;
    set(false);
    button.focus();
  });
  return () => set(false);
}
