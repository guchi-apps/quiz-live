/**
 * 大会の設定（JSON）の型と形式チェック。
 * サーバーのアップロード受付と、司会用画面の両方から使えるように依存を持たない。
 *
 * 選択肢の番号は、設定・通信・保存のすべてで **1始まり**（1 = 最初の選択肢）。
 */

import { MAX_CUT_POINTS, type CutSetting } from "./cut.js";
import { encodePicks, MIN_PICK_CHOICES, normalizeCode } from "./picks.js";
import { GUESS_LIMIT } from "./protocol.js";

export type EventMode = "individual" | "team";
/** チームの戦い方。`shared`は1チーム1回答（チームの誰が答えてもよく、チームの回答は1つ） */
export type TeamScoring = "average" | "sum" | "shared";
/** 正解の強調。`manual`は司会の操作（`highlight`）を待つ */
export type RevealHighlight = "auto" | "manual";
/** チーム戦の参加方法。`url`はチームごとのQRコード、`select`は共通のQRコードで開いて登録時にチームを選ぶ */
export type TeamJoin = "url" | "select";
/**
 * 同点の順位の決め方。`numeric`は数値予想問題、`time`は正解した問題の回答時間の合計が短い順
 * （チーム戦は戦い方に合わせて、平均はメンバーの平均・合計は総和・1チーム1回答はチームの回答の合計）
 */
export type TiebreakType = "numeric" | "time";
export type Tiebreak = { type: TiebreakType; upToRank: number } | { type: "none" };

export interface Team {
  code: string;
  name: string;
  /** `#rrggbb` */
  color: string;
}

export interface Question {
  q: string;
  /** 2〜4個。画像のある選択肢は空文字にできる */
  choices: string[];
  /** 選択肢の画像ID（`choices`と同じ並び）。画像が1枚も無い問題には、項目自体を付けない */
  images?: (string | null)[];
  /**
   * 答え方（#248）。`multi`は正解が2つ以上の複数選択、`order`は全部の選択肢を正しい順に並べる。
   * 1択の問題には、項目自体を付けない
   */
  type?: "multi" | "order";
  /** 複数選択で、正解の数を参加者に伝えない。伝える問題には、項目自体を付けない */
  hideCount?: true;
  /**
   * 正解の番号（1始まり）。複数選択・順番選択は、番号を並べた数字（1と3なら13、2→4→3→1なら2431。
   * `src/shared/picks.ts`）。設定のJSONでは番号の配列（`[1, 3]`）でも書ける
   */
  answer: number;
  points: number;
  seconds: number;
  note: string | null;
  /** この問題の後でセクションを区切る（足切り。個人戦だけ）。区切らない問題には、項目自体を付けない */
  cut?: CutSetting;
}

/** 画像ID。大会に保存した画像を指し、サーバーが乱数で決める */
export const IMAGE_ID = /^[0-9a-f]{32}$/;

export interface TiebreakQuestion {
  q: string;
  answer: number;
  unit: string | null;
  seconds: number;
}

/** 数値予想問題の制限時間の初期値。数値の入力は選択より時間がかかる */
export const TIEBREAK_SECONDS = 30;

/** 制限時間の初期値 */
export const DEFAULT_SECONDS = 10;
/** 締め切りの猶予時間の初期値 */
export const GRACE_SECONDS = 2;
/** カウントダウンの効果音が鳴る制限時間。音源はそれぞれの長さに合わせて登録する */
export const SOUND_SECONDS = [10, 15, 20] as const;
/**
 * 10秒の問題で、数え始める前に置く「ため」（ミリ秒）。出題と同時に音を途中から鳴らすと頭が欠けるので、
 * この間に鳴り始められるようにする。画面は制限時間の秒数を出したままで、締め切りもこの分だけ後ろになる
 */
export const SOUND_LEAD_MS = 500;
/** その制限時間の問題に置く「ため」。効果音の登録の有無によらず同じ */
export const leadMs = (seconds: number): number => (seconds === 10 ? SOUND_LEAD_MS : 0);

export interface EventConfig {
  title: string;
  mode: EventMode;
  teams: Team[];
  teamScoring: TeamScoring;
  /** 個人戦では常に`url` */
  teamJoin: TeamJoin;
  /** 待機中のスクリーンに参加用のQRコードを出すか（`false`は紙で配る運用） */
  screenQr: boolean;
  defaultSeconds: number;
  graceSeconds: number;
  allowChange: boolean;
  /**
   * スクリーンのランキングと参加者の画面に回答時間を出すか。順位の決め方は変わらない。
   * 司会の「参加者」とCSVには設定にかかわらず出す
   */
  showAnswerTime: boolean;
  rankingSize: number;
  /** 正解発表で、人数が出てから正解を強調するまでの間 */
  revealDelaySeconds: number;
  /**
   * `manual`のときだけ持つ（省略は`auto`）。前の版へ戻しても、自動の大会の設定は
   * 前の版の入力ページから保存し直せるように（知らない項目は断られる）
   */
  revealHighlight?: "manual";
  tiebreak: Tiebreak;
  questions: Question[];
  tiebreakQuestions: TiebreakQuestion[];
}

/** 1チーム1回答の大会か。個人の順位と同点決勝は無く、回答はチームで1つ */
export const isSharedAnswer = (config: Pick<EventConfig, "mode" | "teamScoring"> | null): boolean =>
  config?.mode === "team" && config.teamScoring === "shared";

export type ConfigResult =
  | { ok: true; config: EventConfig }
  | { ok: false; errors: string[] };

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** 入力を検査し、省略された項目に初期値を入れて返す。誤りはまとめて返す。 */
export function parseConfig(input: unknown): ConfigResult {
  const errors: string[] = [];

  if (!isObject(input)) return { ok: false, errors: ["設定はオブジェクトで書いてください"] };

  /** 書き間違い（`allowChanges`など）が初期値で黙って通らないようにする */
  const knownKeys = (value: Json, path: string, keys: string[]) => {
    for (const key of Object.keys(value)) {
      if (!keys.includes(key)) errors.push(`${path}${key}: 使えない項目です`);
    }
  };

  const text = (value: unknown, path: string, max: number): string => {
    if (typeof value !== "string" || value.trim() === "" || value.length > max) {
      errors.push(`${path}: 1〜${max}文字の文字列にしてください`);
      return "";
    }
    return value;
  };

  const optionalText = (value: unknown, path: string, max: number): string | null =>
    value === undefined || value === null || value === "" ? null : text(value, path, max);

  const integer = (
    value: unknown,
    path: string,
    min: number,
    max: number,
    fallback?: number,
  ): number => {
    if (value === undefined && fallback !== undefined) return fallback;
    if (!Number.isInteger(value) || (value as number) < min || (value as number) > max) {
      errors.push(`${path}: ${min}〜${max}の整数にしてください`);
      return fallback ?? min;
    }
    return value as number;
  };

  const oneOf = <T extends string>(value: unknown, path: string, options: T[]): T => {
    const first = options[0] as T;
    if (value === undefined) return first;
    if (!options.includes(value as T)) {
      errors.push(`${path}: ${options.join(" / ")} のどれかにしてください`);
      return first;
    }
    return value as T;
  };

  const list = (value: unknown, path: string, min: number, max: number): unknown[] => {
    if (!Array.isArray(value) || value.length < min || value.length > max) {
      errors.push(`${path}: ${min}〜${max}件の配列にしてください`);
      return [];
    }
    return value;
  };

  const objects = <T>(
    values: unknown[],
    path: string,
    build: (value: Json, path: string) => T,
  ): T[] =>
    values.flatMap((value, index) => {
      const itemPath = `${path}[${index + 1}]`;
      if (!isObject(value)) {
        errors.push(`${itemPath}: オブジェクトにしてください`);
        return [];
      }
      return [build(value, itemPath)];
    });

  /** 複数選択・順番選択の正解。番号の配列か、番号を並べた数字で書ける */
  const pickedAnswer = (value: unknown, path: string, type: "multi" | "order", count: number): number => {
    if (count < MIN_PICK_CHOICES) {
      errors.push(`${path}: 複数選択・順番選択は、選択肢を${MIN_PICK_CHOICES}個以上にしてください`);
      return 0;
    }
    const code =
      Array.isArray(value) && value.every((pick) => Number.isInteger(pick) && pick >= 1 && pick <= 9)
        ? encodePicks(value as number[])
        : Number.isInteger(value)
          ? (value as number)
          : 0;
    const normalized = normalizeCode({ choices: Array(count), type, answer: code }, code);
    const length = String(code).length;
    if (normalized === null || (type === "multi" && length < 2)) {
      errors.push(
        type === "multi"
          ? `${path}: 正解の選択肢を2つ以上、重ならないように選んでください`
          : `${path}: すべての選択肢に、重ならないように順番を付けてください`,
      );
      return 0;
    }
    return normalized;
  };

  const cutSetting = (value: unknown, path: string): CutSetting | null => {
    if (value === undefined || value === null) return null;
    if (!isObject(value)) {
      errors.push(`${path}: オブジェクトにしてください`);
      return null;
    }
    knownKeys(value, `${path}.`, value.type === "live" ? ["type"] : ["type", "value"]);
    const type = oneOf(value.type, `${path}.type`, ["live", "points", "percent"]);
    if (type === "live") return { type };
    if (value.value === undefined) {
      errors.push(`${path}.value: 数値を入れてください`);
      return null;
    }
    return type === "points"
      ? { type, value: integer(value.value, `${path}.value`, 0, MAX_CUT_POINTS) }
      : { type, value: integer(value.value, `${path}.value`, 1, 99) };
  };

  knownKeys(input, "", [
    "title",
    "mode",
    "teams",
    "teamScoring",
    "teamJoin",
    "screenQr",
    "defaultSeconds",
    "graceSeconds",
    "allowChange",
    "showAnswerTime",
    "rankingSize",
    "revealDelaySeconds",
    "revealHighlight",
    "tiebreak",
    "questions",
    "tiebreakQuestions",
  ]);

  const mode = oneOf<EventMode>(input.mode, "mode", ["individual", "team"]);
  const defaultSeconds = integer(input.defaultSeconds, "defaultSeconds", 1, 600, DEFAULT_SECONDS);

  const teams =
    mode === "team"
      ? objects(list(input.teams, "teams", 2, 50), "teams", (team, path) => {
          knownKeys(team, `${path}.`, ["code", "name", "color"]);
          const code = typeof team.code === "string" ? team.code : "";
          if (!/^[a-z0-9-]{1,16}$/.test(code)) {
            errors.push(`${path}.code: 英小文字・数字・ハイフンの1〜16文字にしてください`);
          }
          const color = typeof team.color === "string" ? team.color : "";
          if (!/^#[0-9a-fA-F]{6}$/.test(color)) {
            errors.push(`${path}.color: #rrggbb の形にしてください`);
          }
          return { code, name: text(team.name, `${path}.name`, 40), color };
        })
      : [];
  if (new Set(teams.map((team) => team.code)).size !== teams.length) {
    errors.push("teams: code が重複しています");
  }

  if (input.allowChange !== undefined && typeof input.allowChange !== "boolean") {
    errors.push("allowChange: true か false にしてください");
  }
  if (input.screenQr !== undefined && typeof input.screenQr !== "boolean") {
    errors.push("screenQr: true か false にしてください");
  }
  if (input.showAnswerTime !== undefined && typeof input.showAnswerTime !== "boolean") {
    errors.push("showAnswerTime: true か false にしてください");
  }
  const teamJoin = oneOf<TeamJoin>(input.teamJoin, "teamJoin", ["url", "select"]);

  let tiebreak: Tiebreak = { type: "numeric", upToRank: 3 };
  if (input.tiebreak === "none") {
    tiebreak = { type: "none" };
  } else if (input.tiebreak !== undefined) {
    if (!isObject(input.tiebreak)) {
      errors.push("tiebreak: オブジェクトにしてください");
    } else {
      const type = oneOf(input.tiebreak.type, "tiebreak.type", ["numeric", "time", "none"]);
      if (type === "none") {
        tiebreak = { type: "none" };
      } else {
        knownKeys(input.tiebreak, "tiebreak.", ["type", "upToRank"]);
        tiebreak = {
          type,
          upToRank: integer(input.tiebreak.upToRank, "tiebreak.upToRank", 1, 100, 3),
        };
      }
    }
  }

  const questions = objects(
    list(input.questions, "questions", 1, 200),
    "questions",
    (question, path): Question => {
      knownKeys(question, `${path}.`, [
        "q",
        "choices",
        "images",
        "type",
        "hideCount",
        "answer",
        "points",
        "seconds",
        "note",
        "cut",
      ]);
      // 足切りは個人戦だけ。チーム戦へ切り替えた設定に残った区切りは落とす
      const cut = mode === "individual" ? cutSetting(question.cut, `${path}.cut`) : null;
      const values = list(question.choices, `${path}.choices`, 2, 4);
      const given = question.images;
      if (given !== undefined && (!Array.isArray(given) || given.length !== values.length)) {
        errors.push(`${path}.images: 選択肢と同じ数の配列にしてください`);
      }
      const images = values.map((_, index) => {
        const image: unknown = Array.isArray(given) ? given[index] : null;
        if (image === null || image === undefined) return null;
        if (typeof image === "string" && IMAGE_ID.test(image)) return image;
        errors.push(`${path}.images[${index + 1}]: 画像IDが正しくありません`);
        return null;
      });
      const choices = values.map((choice, index) =>
        // 画像のある選択肢は、文字が無くてもよい
        images[index] && typeof choice === "string" && choice.trim() === ""
          ? ""
          : text(choice, `${path}.choices[${index + 1}]`, 100),
      );
      const type = question.type === undefined ? undefined : oneOf(question.type, `${path}.type`, ["multi", "order"]);
      if (question.hideCount !== undefined && typeof question.hideCount !== "boolean") {
        errors.push(`${path}.hideCount: true か false にしてください`);
      }
      return {
        q: text(question.q, `${path}.q`, 500),
        choices,
        ...(images.some(Boolean) ? { images } : {}),
        ...(type ? { type } : {}),
        ...(type === "multi" && question.hideCount === true ? { hideCount: true as const } : {}),
        answer: type
          ? pickedAnswer(question.answer, `${path}.answer`, type, choices.length)
          : integer(question.answer, `${path}.answer`, 1, choices.length || 4),
        points: integer(question.points, `${path}.points`, 1, 100, 1),
        seconds: integer(question.seconds, `${path}.seconds`, 1, 600, defaultSeconds),
        note: optionalText(question.note, `${path}.note`, 500),
        ...(cut ? { cut } : {}),
      };
    },
  );

  const tiebreakQuestions = objects(
    list(input.tiebreakQuestions ?? [], "tiebreakQuestions", 0, 20),
    "tiebreakQuestions",
    (question, path): TiebreakQuestion => {
      knownKeys(question, `${path}.`, ["q", "answer", "unit", "seconds"]);
      if (!Number.isFinite(question.answer) || Math.abs(question.answer as number) > GUESS_LIMIT) {
        errors.push(`${path}.answer: 絶対値が10億までの数値にしてください`);
      }
      return {
        q: text(question.q, `${path}.q`, 500),
        answer: question.answer as number,
        unit: optionalText(question.unit, `${path}.unit`, 20),
        seconds: integer(question.seconds, `${path}.seconds`, 1, 600, TIEBREAK_SECONDS),
      };
    },
  );

  const config: EventConfig = {
    title: text(input.title, "title", 100),
    mode,
    teams,
    teamScoring: oneOf<TeamScoring>(input.teamScoring, "teamScoring", ["average", "sum", "shared"]),
    teamJoin: mode === "team" ? teamJoin : "url",
    screenQr: input.screenQr !== false,
    defaultSeconds,
    graceSeconds: integer(input.graceSeconds, "graceSeconds", 0, 120, GRACE_SECONDS),
    allowChange: input.allowChange === true,
    showAnswerTime: input.showAnswerTime === true,
    rankingSize: integer(input.rankingSize, "rankingSize", 1, 100, 10),
    revealDelaySeconds: integer(input.revealDelaySeconds, "revealDelaySeconds", 0, 30, 3),
    ...(oneOf<RevealHighlight>(input.revealHighlight, "revealHighlight", ["auto", "manual"]) === "manual"
      ? { revealHighlight: "manual" as const }
      : {}),
    tiebreak,
    questions,
    tiebreakQuestions,
  };

  return errors.length > 0 ? { ok: false, errors } : { ok: true, config };
}
