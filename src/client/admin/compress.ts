/** 選んだ画像を、配る大きさのJPEGに縮小する。ブラウザの機能だけを使う。 */
import { fitSize } from "./editor-model.js";

/** 長い辺の上限。スクリーンの枠（横402px）と、高精細なスマホの枠に足りる大きさ */
const MAX_EDGE = 640;
/** 目標の大きさ。会場の弱い回線で、4枚を数秒で読めるようにする */
const TARGET_BYTES = 100 * 1024;
const QUALITIES = [0.82, 0.7, 0.55];

function toJpeg(bitmap: ImageBitmap, edge: number, quality: number): Promise<Blob> {
  const canvas = document.createElement("canvas");
  Object.assign(canvas, fitSize(bitmap.width, bitmap.height, edge));
  const context = canvas.getContext("2d")!;
  // JPEGは透明を持てないので、白を敷く
  context.fillStyle = "#fff";
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.imageSmoothingQuality = "high";
  context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => (blob ? resolve(blob) : reject(new Error("画像を変換できません"))),
      "image/jpeg",
      quality,
    );
  });
}

/** 読めない形式なら失敗する。目標より大きければ、画質、次に大きさを下げる */
export async function compressImage(file: Blob): Promise<Blob> {
  // スマホの写真の向き（Exif）を反映する
  const bitmap = await createImageBitmap(file, { imageOrientation: "from-image" });
  try {
    for (let edge = MAX_EDGE; ; edge = Math.round(edge * 0.75)) {
      for (const quality of QUALITIES) {
        const blob = await toJpeg(bitmap, edge, quality);
        if (blob.size <= TARGET_BYTES || (edge <= 320 && quality === QUALITIES.at(-1))) return blob;
      }
    }
  } finally {
    bitmap.close();
  }
}
