/**
 * 司会用画面の見出しの、効果音のチップと小窓に出す内容。どの端末で音が出ているかをまとめる（#284）。
 * テストから使うため、DOMを使わない。
 */
import type { SoundOn } from "../../shared/protocol.js";

export interface SoundStatus {
  /** どこかで鳴っている */
  on: boolean;
  /** チップの文言（スマホはアイコンだけを出す） */
  label: string;
  /** スマホのチップと読み上げに使う、状態の説明 */
  description: string;
  /** 2台以上で鳴っていて、音が重なる */
  overlap: boolean;
  /** 小窓の一覧（端末の種類と、鳴っている台数の表示） */
  rows: { name: string; value: string; on: boolean }[];
}

function count(n: number): string {
  return n > 1 ? `${n}台` : "";
}

/**
 * @param self この端末で鳴らしている
 * @param others ほかの端末で鳴らしている数（`AdminState.soundOn`。状態が無ければ`null`）
 */
export function soundStatus(self: boolean, others: SoundOn | null | undefined): SoundStatus {
  const screen = others?.screen ?? 0;
  const admin = others?.admin ?? 0;
  const places = [
    self ? "この端末" : "",
    screen > 0 ? `スクリーン${count(screen)}` : "",
    admin > 0 ? `ほかの司会用画面${count(admin)}` : "",
  ].filter(Boolean);
  const on = places.length > 0;
  const total = (self ? 1 : 0) + screen + admin;
  return {
    on,
    label: on ? `🔊 ${places.join("・")}で音あり` : "🔇 音",
    description: on ? `効果音：${places.join("・")}で音あり` : "効果音：どこも鳴らしていません",
    overlap: total >= 2,
    rows: [
      { name: "この端末", value: self ? "音あり" : "なし", on: self },
      { name: "スクリーン", value: screen > 0 ? `${screen}台` : "なし", on: screen > 0 },
      { name: "司会用画面（ほかの端末）", value: admin > 0 ? `${admin}台` : "なし", on: admin > 0 },
    ],
  };
}
