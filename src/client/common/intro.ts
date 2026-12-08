/**
 * 操作説明（遊び方）の文面。スクリーンと参加者の画面で同じものを使う（DOMに触れない）。
 * 見出しは共通にし、説明文だけを大会の設定（押し直しの可否・順位の決め方）で出し分ける。
 * 制限時間は問題ごとに違えられるため、秒数は出さない。
 */
import type { IntroView } from "../../shared/protocol.js";

export interface IntroStep {
  /** スクリーンの見出し。`\n`で改行する */
  title: string;
  /** 参加者の画面の見出し（1行） */
  short: string;
  /** 説明文。`strong`は太字で目立たせる部分（文の先頭に置く） */
  strong: string;
  text: string;
  /** 回答ボタンの見本（A〜D）を添える */
  buttons?: boolean;
}

export interface IntroText {
  steps: IntroStep[];
  /** 「次の画面から第N問が始まります」。出せる問題が無ければ`null` */
  next: string | null;
}

function answerStep(intro: IntroView): IntroStep {
  const base = { title: "制限時間\nあり", short: "制限時間があります" };
  const remaining = "残りはスクリーンの時計とスマホのバーで分かります。";
  if (intro.scoring === "shared") {
    return intro.allowChange
      ? { ...base, strong: "チームで1つの答え。", text: `締め切りまでチームの誰でも押し直せます。${remaining}` }
      : {
          ...base,
          strong: "チームで1つの答え。誰が押してもOK。",
          text: `チームで最初に押された答えで決まります。${remaining}`,
        };
  }
  return intro.allowChange
    ? { ...base, strong: "締め切りまでなら押し直せます。", text: `最後に押した答えが有効です。${remaining}` }
    : { ...base, strong: "最初に押した答えで決まります。", text: `押し直しはできません。${remaining}` };
}

function rankStep(intro: IntroView): IntroStep {
  const base = { title: "速さは\n関係なし", short: "速さは関係ありません" };
  switch (intro.scoring) {
    case "individual":
      return { ...base, strong: "正解した問題の点数の合計で順位が決まります。", text: "落ち着いて選んでください。" };
    case "average":
      return {
        ...base,
        strong: "チームの順位はメンバーの平均点で決まります。",
        text: "1問でも答えた人が人数に入ります。",
      };
    case "sum":
      return { ...base, strong: "チームの順位はメンバーの合計点で決まります。", text: "全員で点数を積み上げましょう。" };
    case "shared":
      return { ...base, strong: "チームの正解の点数の合計で順位が決まります。", text: "相談して選んでください。" };
  }
}

export function introText(intro: IntroView): IntroText {
  return {
    steps: [
      {
        title: "問題は\nこのスクリーンに",
        short: "問題はスクリーンに出ます",
        strong: "",
        text: "問題文と選択肢はスクリーンに大きく出ます。スマホにも同じ問題が出ます。",
      },
      {
        title: "スマホの\nボタンで回答",
        short: "ボタンを押して回答",
        strong: "",
        text: "色と記号はスクリーンと同じです。",
        buttons: true,
      },
      answerStep(intro),
      rankStep(intro),
    ],
    next: intro.next === null ? null : `次の画面から 第${intro.next}問 が始まります`,
  };
}
