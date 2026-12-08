/** 会場に貼るQRポスター（A4縦）。QRコードは同梱の`/vendor/qrcode.js`でブラウザ内で作る。 */
import type { AdminState } from "../../shared/protocol.js";
import type { KeyValueStore } from "../common/connection.js";
import { adminStore, posterPages, textColorOn, type PosterPage } from "./model.js";

/** `/vendor/qrcode.js`が定義するグローバル関数 */
declare const qrcode: (
  typeNumber: 0,
  errorCorrectionLevel: "M",
) => {
  addData(data: string): void;
  make(): void;
  createSvgTag(options: { cellSize: number; scalable: boolean }): string;
};

const STEPS = [
  "カメラでQRコードを読み取る",
  "ニックネームを入れて「参加する」",
  "画面を開いたまま、スクリーンを見て待つ",
];

function node<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className = "",
  ...children: (Node | string)[]
): HTMLElementTagNameMap[K] {
  const created = document.createElement(tag);
  if (className) created.className = className;
  created.append(...children);
  return created;
}

function qrImage(url: string): HTMLElement {
  const code = qrcode(0, "M");
  code.addData(url);
  code.make();
  const box = node("div", "qr");
  // 中身は白黒の図形だけで、URLの文字は含まれない
  box.innerHTML = code.createSvgTag({ cellSize: 4, scalable: true });
  return box;
}

function poster({ heading, kicker, color, url, chooseTeam }: PosterPage): HTMLElement {
  const steps = chooseTeam ? [STEPS[0]!, "自分のチームを選び、ニックネームを入れて「参加する」", STEPS[2]!] : STEPS;
  const band = node("div", "band", node("small", "", kicker), node("strong", "", heading));
  band.style.background = color;
  band.style.color = textColorOn(color);
  // 長い名前は小さくして、帯に収める
  const length = [...heading].length;
  band.querySelector("strong")!.style.fontSize =
    length <= 7 ? "25mm" : length <= 12 ? "16mm" : length <= 30 ? "11mm" : "7mm";

  return node(
    "section",
    "poster",
    band,
    node("p", "join", "スマホで読み取って参加"),
    qrImage(url),
    node("ol", "", ...steps.map((step) => node("li", "", step))),
    node("p", "url", url),
  );
}

/** 画面の幅が足りないときは縮めて見せる。印刷はCSSで実寸に戻す */
function fit() {
  for (const page of document.querySelectorAll<HTMLElement>(".poster")) {
    page.style.zoom = "1";
    page.style.zoom = String(Math.min(1, document.documentElement.clientWidth / page.offsetWidth));
  }
}

function localStore(): KeyValueStore | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

async function start() {
  const message = document.getElementById("message")!;
  const eventId = new URLSearchParams(location.search).get("event") ?? "";
  const key = adminStore(localStore()).keyFor(eventId);
  if (!/^[a-z0-9][a-z0-9-]{0,31}$/.test(eventId) || key === null) {
    message.textContent = "司会用画面でログインしてから、「QRポスター」を開いてください。";
    return;
  }

  try {
    const response = await fetch(`/api/events/${eventId}/state?role=admin`, {
      headers: { Authorization: `Bearer ${key}` },
    });
    if (!response.ok) {
      message.textContent =
        response.status === 404
          ? "その大会IDはありません。司会用画面から開き直してください。"
          : "開けませんでした。司会用画面でログインし直してください。";
      return;
    }
    const pages = posterPages((await response.json()) as AdminState, location.origin, eventId);
    if (pages.length === 0) {
      message.textContent = "大会の設定を読み込んでから開いてください。";
      return;
    }
    document.getElementById("pages")!.replaceChildren(...pages.map(poster));
    message.textContent = `A4縦・${pages.length}枚。余白は「なし」、背景の色を印刷する設定にしてください。`;
    document.getElementById("print")!.hidden = false;
    fit();
  } catch {
    message.textContent = "通信できませんでした。再読み込みしてください。";
  }
}

document.getElementById("print")!.addEventListener("click", () => print());
addEventListener("resize", fit);
void start();
