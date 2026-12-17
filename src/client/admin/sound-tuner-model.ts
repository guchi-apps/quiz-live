/** 効果音の開始時刻の表記と増減。保存する値は「0秒になる位置」（`zeroMs`）のまま */
import { SOUND_LEAD_MS, SOUND_SECONDS } from "../../shared/config.js";
import { MAX_SOUND_ZERO_MS } from "../../shared/protocol.js";

/** 音を`ms`だけ早くする（負なら遅くする）。早くするほど「0秒になる位置」は音源の後ろへ動く */
export function shiftEarlier(zeroMs: number, ms: number): number {
  return Math.min(MAX_SOUND_ZERO_MS, Math.max(0, zeroMs + ms));
}

/** `value`は数え始め（画面の秒数が進み始める基準）との差、`detail`は画面に秒数が出てからの鳴り方 */
export function startLabel(zeroMs: number): { value: string; detail: string } {
  const earlierMs = zeroMs - SOUND_SECONDS * 1000;
  const format = (ms: number) => (Math.abs(ms) / 1000).toFixed(2);
  const value =
    earlierMs === 0 ? "ずらさない" : `${format(earlierMs)}秒 ${earlierMs > 0 ? "早く" : "遅く"}`;
  const number = `画面に「${SOUND_SECONDS}」が出`;
  const waitMs = SOUND_LEAD_MS - earlierMs;
  if (waitMs > 0) return { value, detail: `${number}てから${format(waitMs)}秒後に、音の頭から鳴り始めます` };
  if (waitMs < 0) return { value, detail: `音の頭${format(waitMs)}秒を飛ばして、${number}るのと同時に鳴り始めます` };
  return { value, detail: `${number}るのと同時に、音の頭から鳴り始めます` };
}
