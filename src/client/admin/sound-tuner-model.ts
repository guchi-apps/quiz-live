/** 効果音の開始時刻の表記と増減。保存する値は「0秒になる位置」（`zeroMs`）のまま */
import { SOUND_SECONDS } from "../../shared/config.js";
import { MAX_SOUND_ZERO_MS } from "../../shared/protocol.js";

/** 音を`ms`だけ早くする（負なら遅くする）。早くするほど「0秒になる位置」は音源の後ろへ動く */
export function shiftEarlier(zeroMs: number, ms: number): number {
  return Math.min(MAX_SOUND_ZERO_MS, Math.max(0, zeroMs + ms));
}

export function startLabel(zeroMs: number): { value: string; detail: string } {
  const earlierMs = zeroMs - SOUND_SECONDS * 1000;
  const seconds = (Math.abs(earlierMs) / 1000).toFixed(2);
  const number = `画面の「${SOUND_SECONDS}」`;
  if (earlierMs > 0) {
    return { value: `${seconds}秒 早く`, detail: `音の頭${seconds}秒を飛ばして、${number}と同時に鳴り始めます` };
  }
  if (earlierMs < 0) {
    return { value: `${seconds}秒 遅く`, detail: `画面が「${SOUND_SECONDS}」になってから${seconds}秒後に鳴り始めます` };
  }
  return { value: "ずらさない", detail: `${number}と同時に、音の頭から鳴り始めます` };
}
