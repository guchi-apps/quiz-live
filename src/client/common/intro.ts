/**
 * 操作説明（遊び方）の文面。スクリーンと参加者の画面で同じものを使う（DOMに触れない）。
 * 見出しは共通にし、説明文だけを大会の設定（押し直しの可否・順位の決め方）で出し分ける。
 * 制限時間は問題ごとに違えられるため、秒数は出さない。
 */
import type { IntroView } from "../../shared/protocol.js";

export interface IntroStep {
  /** 見出し。スクリーンと参加者の画面で共通（1行・名詞止め） */
  title: string;
  /**
   * 説明文。`strong`は太字で目立たせる部分（文の先頭に置く）。
   * 語の途中で折り返さないよう、画面は`keep-all`で出し、文節の切れ目（ゼロ幅空白）と`\n`でだけ改行する
   */
  strong: string;
  text: string;
  /** 回答ボタンの見本（1〜4）を添える */
  buttons?: boolean;
}

export interface IntroText {
  steps: IntroStep[];
  /** 「次の画面から第N問が始まります」。出せる問題が無ければ`null` */
  next: string | null;
}

/** `|`を、折り返してよい位置（ゼロ幅空白）にする */
const phrases = (text: string) => text.replaceAll("|", "\u200B");

function answerStep(intro: IntroView): IntroStep {
  const base = { title: "制限時間あり" };
  const remaining = phrases("残りは|スクリーンの|時計と|スマホの|バーで|分かります。");
  if (intro.scoring === "shared") {
    return intro.allowChange
      ? { ...base, strong: phrases("チームで|1つの|答え。"), text: `${phrases("締め切りまで|チームの|誰でも|押し直せます。")}\n${remaining}` }
      : {
          ...base,
          strong: phrases("チームで|1つの|答え。|誰が|押しても|OK。"),
          text: `${phrases("チームで|最初に|押された|答えで|決まります。")}\n${remaining}`,
        };
  }
  return intro.allowChange
    ? { ...base, strong: phrases("締め切りまでなら|押し直せます。"), text: `${phrases("最後に|押した|答えが|有効です。")}\n${remaining}` }
    : { ...base, strong: phrases("最初に|押した|答えで|決まります。"), text: `${phrases("押し直しは|できません。")}\n${remaining}` };
}

function rankStep(intro: IntroView): IntroStep {
  const base = { title: "速さは関係なし" };
  switch (intro.scoring) {
    case "individual":
      return { ...base, strong: phrases("正解した|問題の|点数の|合計で|順位が|決まります。"), text: phrases("落ち着いて|選んでください。") };
    case "average":
      return {
        ...base,
        strong: phrases("チームの|順位は|メンバーの|平均点で|決まります。"),
        text: phrases("1問でも|答えた|人が|人数に|入ります。"),
      };
    case "sum":
      return { ...base, strong: phrases("チームの|順位は|メンバーの|合計点で|決まります。"), text: phrases("全員で|点数を|積み上げましょう。") };
    case "shared":
      return { ...base, strong: phrases("チームの|正解の|点数の|合計で|順位が|決まります。"), text: phrases("相談して|選んでください。") };
  }
}

export function introText(intro: IntroView): IntroText {
  return {
    steps: [
      {
        title: "問題はスクリーンに表示",
        strong: "",
        text: `${phrases("問題文と|選択肢は|スクリーンに|大きく|出ます。")}\n${phrases("スマホにも|同じ|問題が|出ます。")}`,
      },
      {
        title: "スマホのボタンで回答",
        strong: "",
        text: phrases("色と|記号は|スクリーンと|同じです。"),
        buttons: true,
      },
      answerStep(intro),
      rankStep(intro),
    ],
    next: intro.next === null ? null : `次の画面から 第${intro.next}問 が始まります`,
  };
}
