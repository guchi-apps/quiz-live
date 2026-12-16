/** スクリーン画面のうち、DOMを使わない計算。テストできるように分けている。 */
import type { ScreenState, TiebreakEntry, TiebreakResult, TiebreakView } from "../../shared/protocol.js";

/** 残り時間の輪の区切りは、これより多くしない（細かくなりすぎるため） */
const TIMER_MAX_SEGMENTS = 30;
/** 1区切りの秒数の候補。制限時間の上限（600秒）は20秒で30区切りに収まる */
const TIMER_UNITS = [1, 2, 5, 10];
/** 残りがこの秒数以下になったら、輪と数字を赤くする */
export const TIMER_LOW_SECONDS = 5;
/** ランキングの1列に並べる行数 */
export const RANKING_ROWS = 5;

/** 30秒以下は1区切り1秒。超える分は1区切りの秒数を大きくする */
export function timerSegments(seconds: number) {
  const unit = TIMER_UNITS.find((value) => seconds <= value * TIMER_MAX_SEGMENTS) ?? 20;
  return { unit, count: Math.ceil(seconds / unit) };
}

export function timerView(remainingMs: number, seconds: number) {
  const number = Math.ceil(Math.max(0, remainingMs) / 1000);
  const { unit, count } = timerSegments(seconds);
  return {
    number,
    lit: Math.min(count, Math.ceil(number / unit)),
    low: number <= TIMER_LOW_SECONDS,
  };
}

/** 1回だけ鳴らす効果音。出題・人数の表示（同点決勝は結果の画面）・正解の強調 */
export type SoundCue = "question" | "reveal" | "correct";
/** 回答を受け付けている間、繰り返す効果音 */
export type SoundLoop = "timer" | "timer-fast";

/** 残り時間に合わせて繰り返す音。時間が0になったら（司会の締め切りでも0が届く）鳴らさない */
export function soundLoop(phase: ScreenState["phase"], remainingMs: number): SoundLoop | null {
  if (phase !== "question" || remainingMs <= 0) return null;
  return remainingMs <= TIMER_LOW_SECONDS * 1000 ? "timer-fast" : "timer";
}

/**
 * 1回だけ鳴らす音を、届いた状態の移り変わりから決める。画面を組み直すたびに忘れないように、
 * 画面を開いている間ずっと同じものを使う。
 * - 開き直した直後の状態では鳴らさない（すでに起きたことのため）
 * - ランキング・待機・操作説明から問題の画面へ戻したときは鳴らさない
 */
export function createSoundCues() {
  let previous: { phase: ScreenState["phase"]; round: number | null } | null = null;
  const asked = new Set<number>();
  /** 正解を強調する前の状態を見た出題。強調したときに1回だけ鳴らす */
  const awaiting = new Set<number>();
  /** 正解の音を鳴らした出題 */
  const done = new Set<number>();

  return {
    /** 届いた状態を、描画の前に渡す。今鳴らす音を返す */
    observe(state: ScreenState): SoundCue | null {
      const round = state.question?.round ?? state.tiebreak?.round ?? null;
      const before = previous;
      previous = { phase: state.phase, round };
      if (round === null) return null;

      const highlightInMs = state.tiebreak ? state.tiebreak.result?.highlightInMs : state.reveal?.highlightInMs;
      // `undefined`はまだ発表前、`null`は司会の操作待ち
      if (!done.has(round) && (state.phase !== "reveal" || highlightInMs !== 0)) awaiting.add(round);
      const first = !asked.has(round);
      asked.add(round);

      if (before === null) return null;
      if (state.phase === "question" && first) return "question";
      if (state.phase === "reveal" && before.round === round && (before.phase === "question" || before.phase === "closed")) {
        return "reveal";
      }
      return null;
    },
    /** 画面が正解を強調する時に呼ぶ。鳴らすなら`true`（出題ごとに1回だけ） */
    highlighted(round: number): boolean {
      if (!awaiting.delete(round)) return false;
      done.add(round);
      return true;
    },
  };
}

/** 正解率の分母は、その問題に回答した人。回答が無ければ`rate`は`null`（司会画面で使う） */
export function revealStats(counts: number[], answer: number) {
  const answered = counts.reduce((sum, count) => sum + count, 0);
  return {
    answered,
    rate: answered === 0 ? null : Math.round(((counts[answer - 1] ?? 0) / answered) * 100),
  };
}

export function joinUrl(origin: string, eventId: string, teamCode: string | null): string {
  const base = `${origin}/e/${eventId}`;
  return teamCode === null ? base : `${base}/t/${teamCode}`;
}

/** `?event=<大会ID>`。指定が無いか、使えない文字があれば`null` */
export function parseEventId(search: string): string | null {
  const value = new URLSearchParams(search).get("event") ?? "";
  return /^[a-z0-9][a-z0-9-]{0,31}$/.test(value) ? value : null;
}

/** チーム戦の待機画面で、1画面に並べるチームの数。超える分は切り替えて出す */
export const TEAMS_PER_PAGE = 12;

/** チーム戦の待機画面で、QRコードを並べる行数・列数・1個の大きさ（1920×1080上のpx） */
export function teamQrLayout(teams: number) {
  const shown = Math.min(teams, TEAMS_PER_PAGE);
  const rows = shown <= 4 ? 1 : 2;
  const columns = Math.max(1, Math.ceil(shown / rows));
  const cardWidth = (1776 - 32 * (columns - 1)) / columns;
  const cardHeight = (720 - 32 * (rows - 1)) / rows;
  const size = Math.floor(Math.min(420, cardWidth - 48, cardHeight - 150));
  return { rows, columns, size };
}

export function paginate<T>(items: T[], size: number): T[][] {
  const pages: T[][] = [];
  for (let start = 0; start < items.length; start += size) {
    pages.push(items.slice(start, start + size));
  }
  return pages;
}

/** チームの平均点は小数になる */
export const formatScore = (score: number) => String(Math.round(score * 100) / 100);

/** 同点決勝の結果の1列に並べる行数 */
export const TIEBREAK_ROWS = 5;

/** 「1位 2人・3位 3人」。チーム戦は`unit`を「チーム」にする */
export const tiebreakTargets = (groups: TiebreakView["groups"], unit = "人") =>
  groups.map((group) => `${group.rank}位 ${group.count}${unit}`).join("・");

export interface TiebreakColumn {
  /** 組が並んでいた順位 */
  rank: number;
  entries: TiebreakEntry[];
  /** この列の後に、載せきれない人がいる */
  others: number;
}

/** 同点決勝の結果を、組ごとに1列`rows`人までの列へ分ける */
export function tiebreakColumns(
  groups: TiebreakResult["groups"],
  rows = TIEBREAK_ROWS,
): TiebreakColumn[] {
  return groups.flatMap((group) => {
    const pages = paginate(group.entries, rows);
    return pages.map((entries, index) => ({
      rank: group.rank,
      entries,
      others: index === pages.length - 1 ? group.count - group.entries.length : 0,
    }));
  });
}

/** これより長い問題文は、右のパネルに縦書きせず、左に横書きする */
export const VERTICAL_QUESTION_MAX = 36;

export const isVerticalQuestion = (text: string) =>
  [...text].length <= VERTICAL_QUESTION_MAX && !text.includes("\n");

/** 縦書きの文章を、立てて組む部分（2桁までの数字と「!?」）とそのほかに分ける */
export function verticalRuns(text: string): { text: string; upright: boolean }[] {
  return text
    .split(/([0-9]+(?:[.,][0-9]+)*|[!?]{2})/)
    .map((run, index) => ({ text: run, upright: index % 2 === 1 && run.length <= 2 }))
    .filter((run) => run.text !== "");
}
