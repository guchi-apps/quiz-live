/** 大会の設定の入力ページの判定。テストできるようにDOMに触れない。 */
import { DEFAULT_SECONDS, GRACE_SECONDS, SOUND_SECONDS, TIEBREAK_SECONDS, type EventConfig, type Question, type Team, type TiebreakQuestion, type TiebreakType } from "../../shared/config.js";
import { newEventId } from "../../event-id.js";
import type { KeyValueStore } from "../common/connection.js";
import type { AiQuestion } from "../../shared/protocol.js";
import { decodePicks, encodePicks, MIN_PICK_CHOICES, pickKind, type PickKind } from "../../shared/picks.js";

// 入力欄の値は、打ちかけ（空欄や「-」）も残せるように文字列で持つ。
// 型にない項目は元の設定のまま引き継ぐので、組み立て直すときは必ず展開（...）する。

/** 問題の後のセクションの区切り。`value`は`live`では使わないが、切り替えて戻れるように持つ */
export type DraftCut = { type: "live" | "points" | "percent"; value: string };

export type DraftQuestion = Omit<Question, "points" | "seconds" | "note" | "cut"> & {
  cut?: DraftCut;
  /** 0は、まだ選んでいない */
  answer: number;
  points: string;
  seconds: string;
  note: string;
  /** AIが作った問題の印。見出しに出すだけで、保存する設定には含めない */
  ai?: true;
};

export type DraftTiebreak = Omit<TiebreakQuestion, "answer" | "unit" | "seconds"> & {
  answer: string;
  unit: string;
  seconds: string;
};

export type Draft = Omit<
  EventConfig,
  | "defaultSeconds"
  | "graceSeconds"
  | "rankingSize"
  | "tiebreak"
  | "questions"
  | "tiebreakQuestions"
> & {
  defaultSeconds: string;
  graceSeconds: string;
  rankingSize: string;
  /** 同点決勝を行う順位。"0"は行わない */
  tiebreakRank: string;
  /** 同点の順位の決め方（行うとき） */
  tiebreakBy: TiebreakType;
  questions: DraftQuestion[];
  tiebreakQuestions: DraftTiebreak[];
};

/** 設定に入れられる問題の数（`src/shared/config.ts`の上限） */
export const MAX_QUESTIONS = 200;

export const newQuestion = (choices: string[] = ["", ""]): DraftQuestion => ({
  q: "",
  choices,
  answer: 0,
  points: "1",
  seconds: "",
  note: "",
});

// 画像の並びは選択肢とそろえる。画像が1枚も無くなったら項目ごと消す
// （保存済みの設定と同じ形にして、未保存の判定がずれないように）

export function setImage(question: DraftQuestion, at: number, id: string | null): void {
  const images = question.choices.map((_, index) => question.images?.[index] ?? null);
  images[at] = id;
  if (images.some(Boolean)) question.images = images;
  else delete question.images;
}

/** 全選択肢の画像を外す（「選択肢の画像」を「付けない」にしたとき） */
export function clearImages(question: DraftQuestion): void {
  delete question.images;
}

/** 画像が1枚でも付いているか */
export const hasImages = (question: DraftQuestion): boolean => Boolean(question.images?.some(Boolean));

export function addChoice(question: DraftQuestion): void {
  question.choices.push("");
  question.images?.push(null);
}

export function removeChoice(question: DraftQuestion, at: number): void {
  question.choices.splice(at, 1);
  question.images?.splice(at, 1);
  if (question.images && !question.images.some(Boolean)) delete question.images;
  // 正解の番号は、残った選択肢に合わせてずらす
  if (pickKind(question) !== "single") {
    const picks = decodePicks(question.answer)
      .filter((pick) => pick !== at + 1)
      .map((pick) => (pick > at + 1 ? pick - 1 : pick));
    question.answer = encodePicks(picks);
    return;
  }
  if (question.answer === at + 1) question.answer = 0;
  else if (question.answer > at + 1) question.answer -= 1;
}

/**
 * 答え方を切り替える（#248）。正解は選び直す。複数選択・順番選択は選択肢が3個以上要るので、
 * 足りなければ空の選択肢を足す
 */
export function setPickKind(question: DraftQuestion, kind: PickKind): void {
  if (pickKind(question) === kind) return;
  question.answer = 0;
  delete question.hideCount;
  if (kind === "single") {
    delete question.type;
    return;
  }
  question.type = kind;
  while (question.choices.length < MIN_PICK_CHOICES) addChoice(question);
}

/** 複数選択の正解を付ける・外す。正解は番号の小さい順に並べた数字で持つ */
export function toggleCorrect(question: DraftQuestion, at: number): void {
  const picks = decodePicks(question.answer);
  const next = picks.includes(at + 1) ? picks.filter((pick) => pick !== at + 1) : [...picks, at + 1];
  question.answer = encodePicks(next.sort((a, b) => a - b));
}

/** 順番選択の正しい順に、選択肢を1つ足す（押した順に1番目・2番目…）。もう付いていれば何もしない */
export function pushOrder(question: DraftQuestion, at: number): void {
  const picks = decodePicks(question.answer);
  if (!picks.includes(at + 1)) question.answer = encodePicks([...picks, at + 1]);
}

/** 縦横の比を保って、長い辺を`max`までに縮める（拡大はしない） */
export function fitSize(width: number, height: number, max: number) {
  const scale = Math.min(1, max / Math.max(width, height));
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

/** AIが作った候補を下書きの問題にする。点数と制限時間は大会の初期値のまま */
export const fromAi = (question: AiQuestion): DraftQuestion => ({
  q: question.q,
  choices: [...question.choices],
  answer: question.answer,
  points: "1",
  seconds: "",
  note: question.note ?? "",
  ai: true,
});

const untouched = JSON.stringify(newQuestion());

/**
 * AIの問題を下書きの末尾へ足す。新しい大会に最初からある空の第1問は、
 * 残すと保存の誤りになるだけなので置き換える。足した問題を返す。
 */
export function appendAi(draft: Draft, questions: AiQuestion[]): DraftQuestion[] {
  if (draft.questions.length === 1 && JSON.stringify(draft.questions[0]) === untouched) {
    draft.questions = [];
  }
  const room = Math.max(0, MAX_QUESTIONS - draft.questions.length);
  const added = questions.slice(0, room).map(fromAi);
  draft.questions.push(...added);
  return added;
}

export const newTiebreakQuestion = (): DraftTiebreak => ({ q: "", answer: "", unit: "", seconds: "" });

const TEAM_COLORS = ["#d7263d", "#1b6ca8", "#e8a90c", "#219a5b", "#8e44ad", "#e8590c", "#0c8599", "#c2255c"];

/**
 * チームコードは参加URLに使うので、決めた後は変えない。消したチームのコードを使い回すと、
 * 印刷したQRポスターと登録済みの参加者が別のチームに付くので、連番ではなく乱数にする。
 */
export function newTeam(teams: Team[]): Team {
  let code = newEventId();
  while (teams.some((team) => team.code === code)) code = newEventId();
  const color =
    TEAM_COLORS.find((value) => !teams.some((team) => team.color === value)) ??
    TEAM_COLORS[teams.length % TEAM_COLORS.length]!;
  // 名前は使っていない最小の番号にする。直した名前や残っているチームは付け替えない
  let number = 1;
  while (teams.some((team) => team.name === `チーム${number}`)) number += 1;
  return { code, name: `チーム${number}`, color };
}

export const emptyDraft = (): Draft => ({
  title: "",
  mode: "individual",
  teams: [],
  teamScoring: "average",
  teamJoin: "url",
  screenQr: true,
  defaultSeconds: String(DEFAULT_SECONDS),
  graceSeconds: String(GRACE_SECONDS),
  allowChange: false,
  showAnswerTime: false,
  rankingSize: "10",
  tiebreakRank: "0",
  tiebreakBy: "numeric",
  questions: [newQuestion()],
  tiebreakQuestions: [],
});

/** 制限時間の欄の選び方。`default`は空欄（初期値に従う）、`custom`は秒数を入力する */
export type SecondsChoice = "default" | "custom" | `${(typeof SOUND_SECONDS)[number]}`;

/** 下書きの秒数が、どの選択肢にあたるか。`custom`は「カスタム」を選んだ欄（打った値が10秒でもそのまま） */
export function secondsChoice(value: string, custom = false): SecondsChoice {
  if (custom) return "custom";
  if (value.trim() === "") return "default";
  const preset = SOUND_SECONDS.find((seconds) => seconds === numeric(value));
  return preset ? `${preset}` : "custom";
}

/**
 * 大会の制限時間の初期値は10・15・20秒から選ぶ。前に入力した他の秒数は初期値を10秒にし、
 * 初期値に従っていた問題には元の秒数を入れて、出題の秒数を変えない
 */
function snapDefaultSeconds(draft: Draft): void {
  const value = numeric(draft.defaultSeconds);
  const preset = SOUND_SECONDS.find((seconds) => seconds === value);
  if (preset) {
    draft.defaultSeconds = String(preset);
    return;
  }
  if (value !== undefined) {
    for (const question of draft.questions) {
      if (question.seconds.trim() === "") question.seconds = String(value);
    }
  }
  draft.defaultSeconds = String(DEFAULT_SECONDS);
}

/** 前の版の設定と下書きにある「正解の強調」の項目を外す（今は常に司会の操作。#295） */
function dropHighlightSettings(value: object): void {
  delete (value as { revealDelaySeconds?: unknown }).revealDelaySeconds;
  delete (value as { revealHighlight?: unknown }).revealHighlight;
}

export function fromConfig(config: EventConfig): Draft {
  const { tiebreak, ...rest } = structuredClone(config);
  dropHighlightSettings(rest);
  const defaultSeconds = SOUND_SECONDS.find((seconds) => seconds === config.defaultSeconds) ?? DEFAULT_SECONDS;
  return {
    ...rest,
    // 前の版で保存した設定には無い
    teamJoin: config.teamJoin ?? "url",
    screenQr: config.screenQr ?? true,
    showAnswerTime: config.showAnswerTime ?? false,
    defaultSeconds: String(defaultSeconds),
    graceSeconds: String(config.graceSeconds),
    rankingSize: String(config.rankingSize),
    // 前の版で保存した設定には、同点決勝の`seconds`が無い
    tiebreakRank: tiebreak.type === "none" ? "0" : String(tiebreak.upToRank),
    tiebreakBy: tiebreak.type === "time" ? "time" : "numeric",
    questions: rest.questions.map(({ cut, ...question }) => ({
      ...question,
      ...(cut ? { cut: { type: cut.type, value: cut.type === "live" ? "" : String(cut.value) } } : {}),
      points: String(question.points),
      // 初期値と同じ問題は空欄にして、初期値を変えたら追従するようにする
      seconds: question.seconds === defaultSeconds ? "" : String(question.seconds),
      note: question.note ?? "",
    })),
    tiebreakQuestions: rest.tiebreakQuestions.map((question) => ({
      ...question,
      answer: String(question.answer),
      unit: question.unit ?? "",
      seconds: (question.seconds ?? TIEBREAK_SECONDS) === TIEBREAK_SECONDS ? "" : String(question.seconds),
    })),
  };
}

/** 空欄は省略（初期値）にする。全角の数字も受け付け、数値でなければ検査で誤りになる */
function numeric(value: string): number | undefined {
  const text = value.normalize("NFKC").trim();
  return text === "" ? undefined : Number(text);
}

/** 保存で送る形（`parseConfig`にかける前の入力） */
export function toInput(draft: Draft): Record<string, unknown> {
  const { tiebreakRank, tiebreakBy, ...rest } = draft;
  const rank = numeric(tiebreakRank);
  return {
    ...rest,
    teams: draft.mode === "team" ? draft.teams : [],
    defaultSeconds: numeric(draft.defaultSeconds),
    graceSeconds: numeric(draft.graceSeconds),
    rankingSize: numeric(draft.rankingSize),
    // 出さない（既定）は送らない。前の版へ戻しても入力ページで保存し直せるように
    showAnswerTime: draft.showAnswerTime ? true : undefined,
    tiebreak: rank === 0 ? { type: "none" } : { type: tiebreakBy, upToRank: rank },
    questions: draft.questions.map(({ ai: _ai, cut, ...question }) => ({
      ...question,
      // 足切りは個人戦だけ
      ...(cut && draft.mode === "individual"
        ? { cut: cut.type === "live" ? { type: cut.type } : { type: cut.type, value: numeric(cut.value) } }
        : {}),
      points: numeric(question.points),
      seconds: numeric(question.seconds),
    })),
    tiebreakQuestions: draft.tiebreakQuestions.map((question) => ({
      ...question,
      answer: numeric(question.answer),
      seconds: numeric(question.seconds),
    })),
  };
}

// ---- 誤りの表示 ----

export interface FieldError {
  /** `parseConfig`の項目の場所（`questions[3].choices[2]`など。番号は1始まり） */
  path: string;
  /** どの項目か */
  label: string;
  message: string;
}

const LABELS: Record<string, string> = {
  title: "大会名",
  teams: "チーム",
  defaultSeconds: "制限時間の初期値",
  graceSeconds: "締め切りの猶予時間",
  rankingSize: "ランキングの表示人数",
  teamScoring: "チームの戦い方",
  teamJoin: "チーム戦の参加方法",
  "tiebreak.upToRank": "同点決勝を行う順位",
  questions: "問題",
  tiebreakQuestions: "同点決勝の問題",
  mode: "個人戦・チーム戦",
  screenQr: "参加用のQRコードの表示",
  allowChange: "回答の押し直し",
  showAnswerTime: "回答時間の表示",
  tiebreak: "同点の順位の決め方",
  "tiebreak.type": "同点の順位の決め方",
};

const ITEM_LABELS: Record<string, string> = {
  q: "の問題文",
  answer: "の正解",
  type: "の答え方",
  hideCount: "の正解の数",
  points: "の点数",
  seconds: "の制限時間",
  note: "の解説",
  unit: "の単位",
  choices: "の選択肢",
  name: "の名前",
  color: "の色",
  code: "の参加URL用の文字",
  images: "の画像",
  cut: "の後の足切り",
};

function label(path: string): string {
  const cut = /^questions\[(\d+)\]\.cut/.exec(path);
  if (cut) return `第${cut[1]}問の後の足切り`;
  const item = /^(questions|tiebreakQuestions|teams)\[(\d+)\](?:\.(\w+)(?:\[(\d+)\])?)?$/.exec(path);
  if (!item) return LABELS[path] ?? path;
  const [, list, number, key, choice] = item;
  const head =
    list === "questions" ? `第${number}問` : list === "teams" ? `${number}行目のチーム` : `同点決勝${number}`;
  return `${head}${key ? (ITEM_LABELS[key] ?? `の${key}`) : ""}${choice ?? ""}`;
}

function message(path: string, original: string): string {
  if (path === "questions") return "問題を1〜200問にしてください";
  if (path === "teams") return "チームを2〜50にしてください";
  // 複数選択・順番選択の正解の誤りは、検査の文言のまま出す
  if (/^questions\[\d+\]\.answer$/.test(path) && original.includes("の整数にしてください")) return "正解を選んでください";
  if (/\.choices\[\d+\]$/.test(path) && original.endsWith("文字の文字列にしてください")) {
    return "文字（100文字まで）を入力するか、画像を追加してください";
  }
  return original.replace("文字の文字列にしてください", "文字で入力してください");
}

/** 「進行の設定」の欄にある項目（`parseConfig`の場所） */
export const PROGRESS_PATHS = [
  "defaultSeconds",
  "graceSeconds",
  "allowChange",
  "rankingSize",
  "showAnswerTime",
  "tiebreak",
  "tiebreak.type",
  "tiebreak.upToRank",
];

/** 画面の上からの順番（基本・チーム・進行の設定・問題・同点決勝） */
function position(path: string): number {
  const order: ((path: string) => boolean)[] = [
    (at) => /^(title|mode)$/.test(at),
    (at) => /^(teams|teamScoring)/.test(at),
    (at) => PROGRESS_PATHS.includes(at),
    (at) => /^questions/.test(at),
    (at) => /^tiebreakQuestions/.test(at),
  ];
  const at = order.findIndex((matches) => matches(path));
  return at < 0 ? order.length : at;
}

/** `parseConfig`の誤り（`場所: 内容`）を、画面で示せる形にして、画面の順に並べる */
export function fieldErrors(errors: string[]): FieldError[] {
  return errors
    .map((error) => {
      const at = error.indexOf(": ");
      const path = at < 0 ? "" : error.slice(0, at);
      return { path, label: label(path), message: message(path, error.slice(at + 2)) };
    })
    .sort(
      (a, b) =>
        position(a.path) - position(b.path) ||
        // 同じ区分では問題の番号順（番号の中の順は、検査した順のまま）
        Number(/\[(\d+)\]/.exec(a.path)?.[1] ?? 0) - Number(/\[(\d+)\]/.exec(b.path)?.[1] ?? 0),
    );
}

/** ダイアログや通知に並べる形（`項目名：内容`） */
export function describeErrors(errors: string[]): string[] {
  return fieldErrors(errors).map(({ path, label, message }) => (path ? `${label}：${message}` : message));
}

// ---- 画面の分け方 ----

/** 入力ページに出す範囲。`all`は問題と設定の全部（新しい大会の最初の入力） */
export type EditorPart = "all" | "questions" | "settings";

/** URLの`?part=`から、出す範囲を決める */
export function partOf(search: string): EditorPart {
  const part = new URLSearchParams(search).get("part");
  return part === "questions" || part === "settings" ? part : "all";
}

/** `parseConfig`の項目の場所が、問題と設定のどちらの画面にあるか */
export const pathPart = (path: string): "questions" | "settings" =>
  /^(questions|tiebreakQuestions)/.test(path) ? "questions" : "settings";

// ---- 下書き ----

export const draftKey = (eventId: string) => `quiz-live:draft:${eventId}`;

export interface StoredDraft {
  /** 下書きの元にした保存済みの設定（`savedText`） */
  base: string;
  draft: Draft;
}

/** 項目の順と、前の版に無い項目の有無に左右されずに比べるための文字列 */
const comparable = (value: object | null) =>
  JSON.stringify(value && { teamJoin: "url", screenQr: true, showAnswerTime: false, ...value }, (_, item: unknown) =>
    item && typeof item === "object" && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : 1)))
      : item,
  );

/** 保存済みの設定が変わったかを比べるための文字列 */
export const savedText = (config: EventConfig | null) => comparable(config);

export const draftOf = (config: EventConfig | null) => (config ? fromConfig(config) : emptyDraft());

export function readDraft(storage: KeyValueStore | null, eventId: string): StoredDraft | null {
  try {
    const value = JSON.parse(storage?.getItem(draftKey(eventId)) ?? "null") as StoredDraft | null;
    const draft = value?.draft;
    if (
      typeof value?.base !== "string" ||
      !Array.isArray(draft?.questions) ||
      !Array.isArray(draft.teams) ||
      !Array.isArray(draft.tiebreakQuestions)
    ) {
      return null;
    }
    // 前の版で残した下書きには無い
    draft.tiebreakBy ??= "numeric";
    dropHighlightSettings(draft);
    snapDefaultSeconds(draft as Draft);
    // 前の版で残した`base`も、今の形にそろえて比べる
    return { ...value, base: savedText(JSON.parse(value.base) as EventConfig | null) };
  } catch {
    return null;
  }
}

/** 下書きを書く（`null`なら消す）。端末に保存できなければ`false` */
export function writeDraft(storage: KeyValueStore | null, eventId: string, value: StoredDraft | null): boolean {
  try {
    if (!storage) return false;
    if (value) storage.setItem(draftKey(eventId), JSON.stringify(value));
    else storage.removeItem(draftKey(eventId));
    return true;
  } catch {
    return false;
  }
}

/**
 * 開いたときに下書きをどう扱うか。
 * - `none`: 下書きは要らない（無いか、保存済みと同じ内容）
 * - `restore`: 下書きの後に保存済みの設定は変わっていないので、そのまま続ける
 * - `conflict`: 別の経路で変わったので、どちらを使うかを選んでもらう
 */
export function draftStatus(
  stored: StoredDraft | null,
  saved: EventConfig | null,
): "none" | "restore" | "conflict" {
  if (!stored) return "none";
  if (comparable(toInput(stored.draft)) === comparable(toInput(draftOf(saved)))) return "none";
  return stored.base === savedText(saved) ? "restore" : "conflict";
}
