/**
 * 参加者画面の確認ページ（`/player/sample`）。サーバーにつながず、固定の架空データで
 * 全部の状態を出す。画面の要素と見た目は、本物の`/player/`のHTMLを読み込んで使う。
 */
import { THEMES, type PlayerState, type QuestionView, type ThemeId, type TiebreakView } from "../../shared/protocol.js";
import { SAMPLE_IMAGE_IDS, sampleImageUrl } from "../common/sample-pictures.js";
import { applyTheme, setupColorModeChoices } from "../common/theme.js";
import { THEME_LABELS } from "../common/theme-model.js";
import { togglePick } from "./model.js";
import { element, render, type Actions, type Model, setupSettingsMenu } from "./view.js";

const question: QuestionView = {
  round: 1,
  number: 3,
  total: 20,
  text: "日本で一番高い山は？",
  choices: ["富士山", "北岳", "奥穂高岳", "槍ヶ岳"],
  points: 2,
  seconds: 10,
  hasNote: true,
  allowChange: false,
  remainingMs: 7_000,
  graceRemainingMs: 10_000,
};

const team = { code: "red", name: "赤チーム", color: "#d7263d" };

const base: PlayerState = {
  role: "player",
  phase: "idle",
  configured: true,
  title: "サンプルクイズ大会",
  mode: "team",
  teamJoin: "url",
  screenQr: true,
  participantCount: 187,
  sharedAnswer: false,
  answerTargets: 187,
  question: null,
  reveal: null,
  ranking: null,
  tiebreak: null,
  intro: null,
  me: { nickname: "たろう", team, answer: null, teamAnswer: null, tiebreak: null, standing: null },
  teams: [],
};

const me = (answer: number | null) => ({ ...base.me!, answer });
const asking: PlayerState = { ...base, phase: "question", question };
const revealed = (answer: number | null): PlayerState => ({
  ...asking,
  phase: "reveal",
  me: me(answer),
  reveal: {
    answer: 1,
    counts: [124, 38, 13, 7],
    note: "富士山は3776m、2番目の北岳は3193mです。",
    highlightInMs: 0,
  },
});

const pictures: QuestionView = {
  ...question,
  text: "この中で「丸」はどれ？",
  choices: ["山", "丸", "", "橋"],
  images: SAMPLE_IMAGE_IDS,
};

// 複数選択・順番選択（#248）
const multi: QuestionView = {
  ...question,
  number: 4,
  text: "次のうち、哺乳類はどれ？",
  choices: ["イルカ", "ペンギン", "コウモリ", "サメ"],
  pick: { kind: "multi", count: 2 },
  seconds: 20,
};
const order: QuestionView = {
  ...question,
  number: 5,
  text: "面積が大きい順に並べてください",
  choices: ["長野県", "北海道", "福島県", "岩手県"],
  pick: { kind: "order" },
  points: 3,
  seconds: 20,
};
const pickRevealed = (of: QuestionView, answer: number, mine: number | null, shown?: number): PlayerState => ({
  ...base,
  phase: "reveal",
  question: { ...of, remainingMs: 0 },
  me: me(mine),
  reveal:
    of === order
      ? shown !== undefined && shown < 4
        ? { answer: Number(String(answer).slice(0, shown) || 0), counts: [0, shown > 0 ? 150 : 0, 0, shown > 1 ? 93 : 0], note: null, shown, highlightInMs: null }
        : { answer, counts: [41, 150, 41, 93], note: null, exact: 41, shown: 4, highlightInMs: 0 }
      : { answer, counts: [148, 71, 96, 40], note: "イルカとコウモリは哺乳類です", exact: 62, highlightInMs: 0 },
});

const entry = (rank: number, nickname: string, correct: number) => ({
  rank,
  nickname,
  teamName: null,
  score: correct,
  correct,
});

const tiebreak: TiebreakView = {
  round: 1,
  number: 1,
  text: "東京タワーの高さは何m？",
  unit: "m",
  seconds: 30,
  allowChange: false,
  remainingMs: 18_000,
  graceRemainingMs: 10_000,
  groups: [{ rank: 1, count: 2 }],
  result: null,
};
// チーム戦なので、同点決勝はチームの同点を分ける（予想はチームで1つ）
const guessing = (
  value: number | null,
  by: { nickname: string; mine: boolean } | null = value === null ? null : { nickname: "たろう", mine: true },
): PlayerState => ({
  ...base,
  phase: "question",
  tiebreak,
  me: { ...base.me!, tiebreak: { value, by } },
});
const guessEntry = (rank: number, name: string, color: string, value: number | null, by: string | null) => ({
  rank,
  nickname: name,
  color,
  by,
  value,
});

const model: Model = {
  state: base,
  recoveryCode: "482913",
  teamCode: "red",
  recovering: false,
  showingCode: false,
  connection: "open",
  pending: null,
  receipt: null,
  remainingMs: 7_000,
  imageUrl: sampleImageUrl,
  draft: [],
  draftEdited: false,
  guessEdited: false,
};

const unregistered: Partial<Model> = {
  state: { ...base, me: null, teams: [team] },
  recoveryCode: null,
};

const cutState = (eliminated: boolean, sectionScore: number): PlayerState => ({
  ...base,
  mode: "individual",
  cut: { section: 1, from: 1, to: 5, max: 5, rule: { type: "points", value: 3 }, minScore: 3, survivors: 146, eliminated: 41 },
  me: { ...base.me!, team: null, eliminated, sectionScore },
});

const SAMPLES: [string, string, Partial<Model>][] = [
  ["cut-passed", "足切り（通過）", { state: cutState(false, 4) }],
  ["cut-out", "足切り（脱落）", { state: cutState(true, 2) }],
  [
    "cut-watching",
    "出題中（脱落して観戦）",
    { state: { ...asking, mode: "individual", me: { ...base.me!, team: null, eliminated: true } } },
  ],
  ["register", "未登録（チーム戦）", unregistered],
  [
    "register-select",
    "未登録（共通のQRでチームを選ぶ）",
    {
      ...unregistered,
      state: {
        ...base,
        me: null,
        teamJoin: "select",
        teams: [
          team,
          { code: "blue", name: "青チーム", color: "#1b6ca8" },
          { code: "yellow", name: "黄チーム", color: "#f2b705" },
        ],
      },
      teamCode: null,
    },
  ],
  ["recover", "復帰コードで戻る", { ...unregistered, recovering: true }],
  ["code", "復帰コードの確認", { showingCode: true }],
  ["idle", "待機", {}],
  ["connecting", "待機（最初の接続中・黄の丸）", { connection: "connecting" }],
  ["reconnecting", "待機（再接続中・赤の丸）", { connection: "reconnecting" }],
  [
    "intro",
    "操作説明（チーム戦・平均点）",
    { state: { ...base, intro: { allowChange: false, scoring: "average", next: 1 } } },
  ],
  [
    "intro-change",
    "操作説明（個人戦・押し直し可）",
    { state: { ...base, mode: "individual", intro: { allowChange: true, scoring: "individual", next: 1 } } },
  ],
  ["question", "出題中（4択）", { state: asking }],
  [
    "marks",
    "出題中（〇×）",
    {
      state: {
        ...asking,
        question: {
          ...question,
          text: "1日は86,400秒である。〇か×か",
          choices: ["〇", "×"],
          points: 1,
        },
      },
    },
  ],
  [
    "long",
    "出題中（長い文章）",
    {
      state: {
        ...asking,
        question: {
          ...question,
          text: "次のうち、哺乳類はどれでしょうか？ よく考えて、一番あてはまるものを1つだけ選んでください。",
          choices: [
            "エンペラーペンギン（南極の鳥）",
            "バンドウイルカ",
            "ホホジロザメ",
            "アオウミガメの仲間のうち一番大きいもの",
          ],
        },
      },
    },
  ],
  ["pictures", "出題中（画像）", { state: { ...asking, question: pictures } }],
  [
    "standby-order",
    "問題の先出し（順番選択）",
    { state: { ...asking, phase: "idle", question: null, standby: { ...order } } },
  ],
  [
    "standby-multi",
    "問題の先出し（複数選択）",
    { state: { ...asking, phase: "idle", question: null, standby: { ...multi } } },
  ],
  ["multi", "出題中（複数選択・2つ選ぶ）", { state: { ...asking, question: multi }, draft: [1] }],
  [
    "multi-hidden",
    "出題中（複数選択・数を伏せる）",
    { state: { ...asking, question: { ...multi, pick: { kind: "multi", count: null } } }, draft: [1, 2, 4] },
  ],
  ["order", "出題中（順番選択）", { state: { ...asking, question: order }, draft: [2, 4] }],
  ["order-sent", "出題中（順番選択・送信済み）", { state: { ...asking, question: order, me: me(2413) } }],
  [
    "order-changed",
    "出題中（順番選択・送った後に選び直し）",
    { state: { ...asking, question: { ...order, allowChange: true }, me: me(2413) }, draft: [2, 4, 3, 1], draftEdited: true },
  ],
  [
    "multi-sending",
    "出題中（複数選択・送信待ち）",
    { state: { ...asking, question: multi }, draft: [1, 3], pending: { answerId: "sample", round: 1, choice: 13 } },
  ],
  ["multi-reveal", "正解発表（複数選択・正解）", { state: pickRevealed(multi, 13, 13) }],
  ["multi-reveal-partial", "正解発表（複数選択・一部だけ当たり）", { state: pickRevealed(multi, 13, 12) }],
  ["order-step", "正解発表（順番選択・1つずつ発表中）", { state: pickRevealed(order, 2431, 2413, 1) }],
  ["order-reveal", "正解発表（順番選択・不正解）", { state: pickRevealed(order, 2431, 2413) }],
  ["pictures-reveal", "正解発表（画像）", { state: { ...revealed(1), question: pictures } }],
  [
    "sending",
    "回答後：送信待ち",
    { state: asking, connection: "reconnecting", pending: { answerId: "sample", round: 1, choice: 1 } },
  ],
  ["sent", "回答後：送信済み", { state: { ...asking, me: me(1) } }],
  ["closed", "時間が0", { state: { ...asking, phase: "closed", me: me(1) } }],
  [
    "late",
    "回答が間に合わない",
    {
      state: { ...asking, phase: "closed" },
      receipt: { round: 1, status: "closed", choice: null },
    },
  ],
  ["correct", "正解発表：正解", { state: revealed(1) }],
  ["wrong", "正解発表：不正解", { state: revealed(2) }],
  ["unanswered", "正解発表：未回答", { state: revealed(null) }],
  [
    "marks-reveal",
    "正解発表：〇×（不正解）",
    {
      state: {
        ...revealed(2),
        question: { ...question, text: "1日は86,400秒である。〇か×か", choices: ["〇", "×"], points: 1 },
        reveal: { answer: 1, counts: [150, 32], note: null, highlightInMs: 0 },
      },
    },
  ],
  [
    "shared-reveal",
    "正解発表（1チーム1回答）",
    { state: { ...revealed(2), sharedAnswer: true, reveal: { answer: 1, counts: [5, 2, 1, 0], note: null, highlightInMs: 0 } } },
  ],
  [
    "correct-time",
    "正解発表：正解（回答時間を表示）",
    { state: { ...revealed(1), showAnswerTime: true, me: { ...me(1), answerTime: 2340 } } },
  ],
  ["tiebreak", "同点決勝：入力", { state: guessing(null) }],
  ["tiebreak-sent", "同点決勝：送信済み", { state: guessing(330) }],
  [
    "tiebreak-change",
    "同点決勝：送信済み（書き換えられる）",
    { state: { ...guessing(330), tiebreak: { ...tiebreak, allowChange: true } } },
  ],
  [
    "tiebreak-teammate",
    "同点決勝：チームの別の人が送信済み",
    { state: guessing(330, { nickname: "はなこ", mine: false }) },
  ],
  [
    "tiebreak-spectator",
    "同点決勝：対象外",
    { state: { ...guessing(null), me: me(null) } },
  ],
  [
    "tiebreak-result",
    "同点決勝：結果",
    {
      state: {
        ...guessing(330),
        phase: "reveal",
        me: {
          ...base.me!,
          tiebreak: { value: 330, by: { nickname: "はなこ", mine: false } },
          standing: { rank: 1, total: 187, score: 18, correct: 17 },
        },
        tiebreak: {
          ...tiebreak,
          result: {
            answer: 333,
            highlightInMs: 0,
            groups: [
              {
                rank: 1,
                count: 2,
                entries: [
                  guessEntry(1, team.name, team.color, 330, "はなこ"),
                  guessEntry(2, "青チーム", "#1b6ef3", 350, "けんじ"),
                ],
              },
            ],
          },
        },
      },
    },
  ],
  [
    "ranking",
    "ランキング",
    {
      state: {
        ...base,
        phase: "ranking",
        me: { ...me(null), standing: { rank: 14, total: 187, score: 8, correct: 7 } },
        ranking: {
          final: false,
          entries: [
            entry(1, "はなこ", 10),
            entry(2, "けんじ", 10),
            entry(3, "みさき", 9),
            entry(4, "ゆうた", 9),
            entry(5, "あおい", 9),
          ],
          teams: [{ rank: 2, name: team.name, color: team.color, score: 6.4, members: 94 }],
        },
      },
    },
  ],
  [
    "ranking-time",
    "ランキング（回答時間を表示）",
    {
      state: {
        ...base,
        mode: "individual",
        showAnswerTime: true,
        phase: "ranking",
        me: { ...me(null), team: null, standing: { rank: 2, total: 48, score: 7, correct: 5, time: 18_020 } },
        ranking: {
          final: false,
          entries: [entry(1, "はなこ", 8), entry(2, "たろう", 7), entry(2, "じろう", 7)],
          teams: null,
        },
      },
    },
  ],
  [
    "ranking-empty",
    "ランキング（集計なし）",
    { state: { ...base, phase: "ranking", ranking: { final: false, entries: [], teams: [] } } },
  ],
];

async function start() {
  const html = await (await fetch("/player/")).text();
  const page = new DOMParser().parseFromString(html, "text/html");
  for (const script of page.querySelectorAll("script")) script.remove();
  document.head.append(...page.head.querySelectorAll('link[rel="stylesheet"], style'));

  const picker = document.createElement("select");
  picker.setAttribute("aria-label", "確認する状態");
  picker.style.cssText = "font-size:16px;padding:10px;width:100%";
  picker.append(...SAMPLES.map(([id, label]) => new Option(`確認用: ${label}`, id)));
  // カラーテーマ（#134）。保存はしない
  const themes = document.createElement("select");
  themes.setAttribute("aria-label", "カラーテーマ");
  themes.style.cssText = picker.style.cssText;
  themes.append(...THEMES.map((theme) => new Option(`テーマ: ${THEME_LABELS[theme]}`, theme)));
  themes.addEventListener("change", () => applyTheme(themes.value as ThemeId, null));
  applyTheme(THEMES[0], null);
  document.body.replaceChildren(picker, themes, ...page.body.children);
  setupColorModeChoices(element("color-mode"), null);
  setupSettingsMenu();

  let current: Model = model;
  // ボタンを押すと「送信待ち…」→「送信済み ✓」の流れを試せる
  const choose = (choice: number) => {
    current = { ...current, pending: { answerId: "sample", round: 1, choice } };
    render(current, actions);
    const before = current;
    setTimeout(() => {
      if (current !== before) return;
      current = { ...current, pending: null, receipt: { round: 1, status: "accepted", choice } };
      render(current, actions);
    }, 1500);
  };
  const redraw = (draft: number[]) => {
    current = { ...current, draft, draftEdited: true };
    render(current, actions);
  };
  const actions: Actions = {
    choose,
    toggle: (choice) => {
      const rule = current.state?.question?.pick;
      if (rule) redraw(togglePick(rule, current.draft, choice));
    },
    reset: () => redraw([]),
    submit: () => {
      const pick = current.state?.question?.pick;
      if (!pick) return;
      const sorted = pick.kind === "order" ? current.draft : [...current.draft].sort((a, b) => a - b);
      current = { ...current, draftEdited: false };
      choose(Number(sorted.join("")));
    },
  };

  function show(id: string) {
    const sample = SAMPLES.find(([key]) => key === id) ?? SAMPLES[0]!;
    picker.value = sample[0];
    history.replaceState(null, "", `#${sample[0]}`);
    element("answers").dataset.key = "";
    element("guess").dataset.round = "";
    current = { ...model, ...sample[2] };
    render(current, actions);
  }

  element("guess").addEventListener("input", () => {
    current = { ...current, guessEdited: true };
    render(current, actions);
  });
  picker.addEventListener("change", () => show(picker.value));
  show(location.hash.slice(1));
}

void start();
