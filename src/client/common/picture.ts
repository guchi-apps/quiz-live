/**
 * 選択肢の画像の表示。枠の大きさは各画面のCSSで決める（横4：縦3。画像は切り取らず全体を出す）。
 */

export const imageUrl = (eventId: string, imageId: string) =>
  `/api/events/${eventId}/images/${imageId}`;

/** 読み込みに失敗したときに取り直すまでの間。弱い回線で空のままにしないため */
const RETRY_MS = [1000, 3000, 6000];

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
