/** 確認ページ（`/screen/sample`）。架空のデータで全状態を表示する。サーバーには接続しない。 */
import { THEMES, type QuestionView, type ScreenState, type TiebreakView } from "../../shared/protocol.js";
import { SAMPLE_IMAGE_IDS, sampleImageUrl } from "../common/sample-pictures.js";
import { applyTheme } from "../common/theme.js";
import { THEME_LABELS } from "../common/theme-model.js";
import { createScreen } from "./view.js";

const base: ScreenState = {
  role: "screen",
  phase: "idle",
  configured: true,
  title: "サンプルクイズ大会",
  mode: "individual",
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
  teams: [],
  teamCounts: [],
  answeredCount: 0,
};

const teams = [
  { code: "red-7k2", name: "赤チーム", color: "#d7263d" },
  { code: "blue-9m4", name: "青チーム", color: "#1b6ca8" },
  { code: "green-3p8", name: "緑チーム", color: "#17804a" },
  { code: "yellow-5d1", name: "黄チーム", color: "#f2b705" },
];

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
  remainingMs: 10000,
  graceRemainingMs: 10000,
};

const marks: QuestionView = {
  ...question,
  number: 4,
  text: "1日は86,400秒である。〇か×か",
  choices: ["〇", "×"],
  points: 1,
  hasNote: false,
};

const long: QuestionView = {
  ...question,
  text: "次のうち、日本で一番高い山はどれでしょうか。なお、標高は国土地理院が公表している値で比べるものとし、山小屋や観測所などの建物の高さは含めません。よく考えて、スマホのボタンで答えてください。",
  choices: [
    "静岡県と山梨県にまたがる、古くから信仰の対象にもなっている富士山",
    "山梨県の南アルプス市にあり、固有の高山植物でも知られる北岳",
    "長野県と岐阜県の境にそびえる、穂高連峰の最高峰である奥穂高岳",
    "鋭くとがった山頂の形から、日本のマッターホルンとも呼ばれる槍ヶ岳",
  ],
};

const pictures: QuestionView = {
  ...question,
  text: "この中で「丸」はどれ？",
  choices: ["山", "丸", "", "橋"],
  images: SAMPLE_IMAGE_IDS,
};

const reveal = {
  answer: 1,
  note: "富士山は3776m、2番目の北岳は3193mです。",
  counts: [124, 38, 13, 7],
  highlightInMs: 4500,
};

// 複数選択・順番選択（#248）
const multi: QuestionView = {
  ...question,
  text: "次のうち、哺乳類はどれ？",
  choices: ["イルカ", "ペンギン", "コウモリ", "サメ"],
  pick: { kind: "multi", count: 2 },
};
const order: QuestionView = {
  ...question,
  text: "面積が大きい順に並べてください",
  choices: ["長野県", "北海道", "福島県", "岩手県"],
  pick: { kind: "order" },
  points: 3,
};
const multiReveal = {
  answer: 13,
  note: "イルカとコウモリは哺乳類です",
  counts: [148, 71, 96, 40],
  exact: 62,
  combos: [
    { code: 13, count: 62 },
    { code: 12, count: 45 },
    { code: 34, count: 24 },
    { code: 23, count: 18 },
    { code: 14, count: 16 },
  ],
  others: { kinds: 4, count: 20 },
  highlightInMs: 3000,
};
const orderReveal = (shown: number) => ({
  answer: 2431,
  note: null,
  counts: [41, 150, 41, 93],
  exact: 41,
  combos: [
    { code: 2413, count: 52 },
    { code: 2431, count: 41 },
    { code: 2341, count: 27 },
    { code: 2143, count: 21 },
    { code: 4231, count: 14 },
  ],
  others: { kinds: 9, count: 28 },
  shown,
  highlightInMs: shown >= 4 ? 0 : null,
});
const revealOf = (view: QuestionView, value: ScreenState["reveal"]): ScreenState => ({
  ...base,
  phase: "reveal",
  question: { ...view, remainingMs: 0 },
  reveal: value,
  answeredCount: 183,
});

const names = [
  "はなこ", "けんじ", "みさき", "ゆうた", "あかり", "そうた", "りん", "はると",
  "ゆい", "たろう", "なまえがながいひとの例です", "じろう",
];
const entries = names.map((nickname, index) => ({
  rank: [1, 1, 3, 3, 3, 6, 6, 6, 9, 9, 11, 11][index]!,
  nickname,
  teamName: null,
  score: [10, 10, 9, 9, 9, 8, 8, 8, 7, 7, 6, 6][index]!,
  correct: 5,
}));

const open = (view: QuestionView, answeredCount: number): ScreenState => ({
  ...base,
  phase: "question",
  question: view,
  answeredCount,
});

const tiebreak: TiebreakView = {
  round: 2,
  number: 1,
  text: "東京タワーの高さは何m？",
  unit: "m",
  seconds: 30,
  allowChange: false,
  remainingMs: 18000,
  graceRemainingMs: 10000,
  groups: [
    { rank: 1, count: 2 },
    { rank: 3, count: 3 },
  ],
  result: null,
};

const guess = (rank: number, nickname: string, value: number | null) => ({
  rank,
  nickname,
  color: null,
  by: null,
  value,
});

const tiebreakResult: TiebreakView = {
  ...tiebreak,
  result: {
    answer: 333,
    highlightInMs: 2000,
    groups: [
      { rank: 1, count: 2, entries: [guess(1, "はなこ", 330), guess(2, "たろう", 350)] },
      {
        rank: 3,
        count: 3,
        entries: [guess(3, "けんじ", 366), guess(3, "みさき", 300), guess(5, "ゆい", null)],
      },
    ],
  },
};

const samples: [string, string, ScreenState][] = [
  ["idle", "待機（個人戦）", base],
  ["teams", "待機（チーム戦）", { ...base, mode: "team", teams }],
  ["teams-select", "待機（チーム戦・共通のQRでチームを選ぶ）", { ...base, mode: "team", teamJoin: "select", teams }],
  ["no-qr", "待機（QRコードを出さない・個人戦）", { ...base, screenQr: false }],
  [
    "teams-no-qr",
    "待機（QRコードを出さない・チーム戦）",
    { ...base, mode: "team", screenQr: false, teams, teamCounts: [48, 51, 45, 43] },
  ],
  ["intro", "操作説明（個人戦・押し直し不可）", { ...base, intro: { allowChange: false, scoring: "individual", next: 1 } }],
  [
    "intro-no-qr",
    "操作説明（QRコードを出さない）",
    { ...base, screenQr: false, intro: { allowChange: false, scoring: "individual", next: 1 } },
  ],
  [
    "cut",
    "足切りの結果",
    {
      ...base,
      cut: { section: 1, from: 1, to: 5, max: 5, rule: { type: "points", value: 3 }, minScore: 3, survivors: 146, eliminated: 41 },
    },
  ],
  [
    "intro-shared",
    "操作説明（1チーム1回答・押し直し可）",
    {
      ...base,
      mode: "team",
      teamJoin: "select",
      teams,
      sharedAnswer: true,
      intro: { allowChange: true, scoring: "shared", next: 1 },
    },
  ],
  [
    "intro-average",
    "操作説明（チーム戦・平均点・途中から）",
    { ...base, mode: "team", teams, intro: { allowChange: false, scoring: "average", next: 6 } },
  ],
  [
    "many-teams",
    "待機（30チーム）",
    {
      ...base,
      mode: "team",
      teams: Array.from({ length: 30 }, (_, index) => ({
        ...teams[index % teams.length]!,
        code: `team-${index + 1}`,
        name: `チーム${index + 1}`,
      })),
    },
  ],
  ["question", "出題中", open(question, 132)],
  ["marks", "出題中（〇×・残り6秒）", open({ ...marks, remainingMs: 6000 }, 171)],
  ["long", "出題中（長い文章）", open(long, 20)],
  ["closed", "時間が0", { ...base, phase: "closed", question: { ...question, remainingMs: 0 }, answeredCount: 182 }],
  ["reveal", "正解発表", { ...base, phase: "reveal", question: { ...question, remainingMs: 0 }, reveal, answeredCount: 182 }],
  ["pictures", "出題中（画像）", open(pictures, 132)],
  ["pictures-reveal", "正解発表（画像）", { ...base, phase: "reveal", question: { ...pictures, remainingMs: 0 }, reveal: { ...reveal, answer: 2 }, answeredCount: 182 }],
  ["marks-reveal", "正解発表（〇×）", { ...base, phase: "reveal", question: { ...marks, remainingMs: 0 }, reveal: { ...reveal, note: null, counts: [150, 32] }, answeredCount: 182 }],
  ["long-reveal", "正解発表（長い文章）", { ...base, phase: "reveal", question: { ...long, remainingMs: 0 }, reveal: { ...reveal, note: "富士山の標高は3776mです。".repeat(6) }, answeredCount: 182 }],
  ["order-standby", "問題の先出し（順番選択）", { ...base, standby: { ...order } }],
  ["multi-standby", "問題の先出し（複数選択）", { ...base, standby: { ...multi } }],
  ["multi", "出題中（複数選択）", open(multi, 128)],
  ["multi-reveal", "正解発表（複数選択）", revealOf(multi, multiReveal)],
  ["multi-pictures-reveal", "正解発表（複数選択・画像）", revealOf({ ...multi, text: pictures.text, choices: pictures.choices, images: pictures.images }, multiReveal)],
  ["order-pictures-reveal", "正解発表（順番選択・画像・1番目を出した）", revealOf({ ...order, text: pictures.text, choices: pictures.choices, images: pictures.images }, orderReveal(1))],
  ["multi-pictures-long-reveal", "正解発表（複数選択・画像3つ・長い問題文と解説）", revealOf({ ...multi, text: long.text, choices: pictures.choices.slice(0, 3), images: pictures.images!.slice(0, 3), hasNote: true }, { ...multiReveal, counts: multiReveal.counts.slice(0, 3), combos: multiReveal.combos.filter(({ code }) => code !== 34 && code !== 14), others: undefined })],
  ["order", "出題中（順番選択）", open(order, 96)],
  ["order-counts", "正解発表（順番選択・人数だけ）", revealOf(order, orderReveal(0))],
  ["order-step", "正解発表（順番選択・1番目を出した）", revealOf(order, orderReveal(1))],
  ["order-reveal", "正解発表（順番選択・全部出した）", revealOf(order, orderReveal(4))],
  ["tiebreak", "同点決勝：出題中", { ...base, phase: "question", tiebreak, answeredCount: 3 }],
  ["tiebreak-closed", "同点決勝：時間が0", { ...base, phase: "closed", tiebreak: { ...tiebreak, remainingMs: 0 }, answeredCount: 4 }],
  ["tiebreak-result", "同点決勝：結果", { ...base, phase: "reveal", tiebreak: tiebreakResult }],
  [
    "tiebreak-team",
    "同点決勝：出題中（チーム戦）",
    {
      ...base,
      mode: "team",
      teams,
      phase: "question",
      tiebreak: { ...tiebreak, groups: [{ rank: 1, count: 2 }] },
      answeredCount: 1,
    },
  ],
  [
    "tiebreak-team-result",
    "同点決勝：結果（チーム戦）",
    {
      ...base,
      mode: "team",
      teams,
      phase: "reveal",
      tiebreak: {
        ...tiebreak,
        groups: [{ rank: 1, count: 2 }, { rank: 3, count: 2 }],
        result: {
          answer: 333,
          highlightInMs: 2000,
          groups: [
            {
              rank: 1,
              count: 2,
              entries: [
                { rank: 1, nickname: teams[0]!.name, color: teams[0]!.color, by: "はなこ", value: 330 },
                { rank: 2, nickname: teams[1]!.name, color: teams[1]!.color, by: "けんじ", value: 350 },
              ],
            },
            {
              rank: 3,
              count: 2,
              entries: [
                { rank: 3, nickname: teams[2]!.name, color: teams[2]!.color, by: "みさき", value: 300 },
                { rank: 4, nickname: teams[3]!.name, color: teams[3]!.color, by: null, value: null },
              ],
            },
          ],
        },
      },
    },
  ],
  [
    "ranking",
    "ランキング（途中経過）",
    { ...base, phase: "ranking", ranking: { entries, teams: null, final: false } },
  ],
  [
    "ranking-time",
    "ランキング（回答時間を表示）",
    {
      ...base,
      showAnswerTime: true,
      phase: "ranking",
      ranking: {
        entries: entries.map((entry, index) => ({ ...entry, time: 9_710 + index * 1_537 })),
        teams: null,
        final: false,
      },
    },
  ],
  [
    "final",
    "ランキング（最終・チーム戦）",
    {
      ...base,
      mode: "team",
      teams,
      phase: "ranking",
      ranking: {
        entries: entries.map((entry, index) => ({ ...entry, teamName: teams[index % 4]!.name })),
        teams: teams.map((team, index) => ({
          rank: index + 1,
          name: team.name,
          color: team.color,
          score: [8.42, 7.9, 7.25, 6.8][index]!,
          members: 47,
        })),
        final: true,
      },
    },
  ],
];

const screen = createScreen(document.getElementById("viewport")!, {
  eventId: "demo",
  origin: location.origin,
  imageUrl: sampleImageUrl,
});
const menu = document.getElementById("menu")!;

function show(id: string) {
  const [key, , state] = samples.find(([name]) => name === id) ?? samples[0]!;
  history.replaceState(null, "", `#${key}`);
  for (const button of Array.from(menu.querySelectorAll("button"))) {
    button.setAttribute("aria-pressed", String(button.value === key));
  }
  screen.reset();
  screen.setReconnecting(false);
  screen.render(state);
}

for (const [key, label] of samples) {
  const button = document.createElement("button");
  button.type = "button";
  button.value = key;
  button.textContent = label;
  button.addEventListener("click", () => show(key));
  menu.append(button);
}

const lost = document.createElement("button");
lost.type = "button";
lost.textContent = "再接続中の表示を切り替え";
let reconnecting = false;
lost.addEventListener("click", () => screen.setReconnecting((reconnecting = !reconnecting)));
menu.append(lost);

// カラーテーマ（#134）。保存はしない
const themes = document.createElement("select");
themes.setAttribute("aria-label", "カラーテーマ");
for (const theme of THEMES) themes.append(new Option(`テーマ: ${THEME_LABELS[theme]}`, theme));
themes.addEventListener("change", () => applyTheme(themes.value as (typeof THEMES)[number], null));
applyTheme(THEMES[0], null);
menu.append(themes);

show(location.hash.slice(1));
