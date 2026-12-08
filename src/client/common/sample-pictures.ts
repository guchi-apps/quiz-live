/** 確認ページ（`/player/sample`・`/screen/sample`）で使う架空の画像。画像IDの代わりに番号を持つ。 */
const svg = (body: string, width = 400, height = 300) =>
  `data:image/svg+xml,${encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}"><rect width="100%" height="100%" fill="#cfe8fb"/>${body}</svg>`,
  )}`;

const PICTURES: Record<string, string> = {
  "1": svg('<path d="M40 260 200 60 360 260Z" fill="#4a6796"/>'),
  "2": svg('<circle cx="200" cy="150" r="90" fill="#e8590c"/>'),
  // 縦長。切り取られずに左右が空くことを確かめる
  "3": svg('<rect x="60" y="60" width="80" height="280" fill="#17804a"/>', 200, 400),
  "4": svg('<path d="M20 200Q200 40 380 200" stroke="#b8442f" stroke-width="16" fill="none"/>'),
};

export const SAMPLE_IMAGE_IDS = ["1", "2", "3", "4"];

export const sampleImageUrl = (id: string) => PICTURES[id] ?? "";
