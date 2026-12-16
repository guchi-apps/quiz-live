/**
 * 選択肢の画像の表示。枠の大きさは各画面のCSSで決める（横4：縦3。画像は切り取らず全体を出す）。
 */

export const imageUrl = (eventId: string, imageId: string) =>
  `/api/events/${eventId}/images/${imageId}`;

/** 読み込みに失敗したときに取り直すまでの間。弱い回線で空のままにしないため */
const RETRY_MS = [1000, 3000, 6000];

/** 先読み中の画像。参照を手放すと、読み終える前に回収されることがある */
let preloading: { key: string; boxes: HTMLElement[] } = { key: "", boxes: [] };

/**
 * 出す前の選択肢の画像を読み込んでおく。画面には置かない。
 * 状態は何度も届くので、同じ画像の組は読み直さない
 */
export function preloadPictures(urls: string[]): void {
  const key = JSON.stringify(urls);
  if (key === preloading.key) return;
  preloading = { key, boxes: urls.map((url) => picture(url, "")) };
}

export function picture(url: string, alt: string): HTMLElement {
  const image = document.createElement("img");
  image.alt = alt;
  image.decoding = "async";
  let tries = 0;
  image.addEventListener("error", () => {
    const wait = RETRY_MS[tries++];
    if (wait !== undefined) setTimeout(() => (image.src = url), wait);
  });
  image.src = url;
  const box = document.createElement("span");
  box.className = "picture";
  box.append(image);
  return box;
}
