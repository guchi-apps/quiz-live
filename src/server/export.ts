/** 結果の書き出し（CSV）。 */
import { isSharedAnswer, type EventConfig, type Question } from "../shared/config";
import { toCsv, type Cell } from "../shared/csv";
import { decodePicks, pickKind } from "../shared/picks";
import type { ExportKind } from "../shared/protocol";
import type { Standings } from "./scoring";
import type { Participant } from "./views";

export interface ExportInput {
  config: EventConfig;
  standings: Standings;
  participants: Participant[];
  /** 問題の番号 → 参加者ID → 選択肢 */
  answers: Map<number, Map<string, number>>;
  /** 問題の番号 → 参加者ID → 回答時間（ミリ秒）。記録より前の回答は無い */
  times?: Map<number, Map<string, number>>;
  /** 数値予想問題の番号 → 参加者ID → 予想値 */
  guesses: Map<number, Map<string, number>>;
}

/** 画像だけの選択肢は、文字の代わりに記号で書く */
const choiceText = ({ choices }: Question, index: number): string | null =>
  choices[index] === "" ? `${index + 1}（画像）` : (choices[index] ?? null);

/**
 * 回答・正解の書き方。複数選択は選択肢を「・」で、順番選択は「→」でつなぐ。
 * 1つしか選んでいない回答は、1択の問題と同じ書き方
 */
function answerText(question: Question, code: number): string | null {
  const picks = decodePicks(code);
  if (picks.length === 1) return choiceText(question, picks[0]! - 1);
  return picks.map((pick) => choiceText(question, pick - 1) ?? String(pick)).join(pickKind(question) === "order" ? "→" : "・");
}

/** ミリ秒を秒（小数2桁）の文字列にする */
const seconds = (ms: number): string => (ms / 1000).toFixed(2);

function rows(kind: ExportKind, input: ExportInput): Cell[][] {
  const { config, standings, participants, answers, guesses } = input;
  const times = input.times ?? new Map<number, Map<string, number>>();

  if (kind === "ranking") {
    // 足切りで脱落した人がいる大会だけ、列を足す
    const cut = standings.individuals.some((entry) => entry.eliminated);
    const eliminated = (section: number | undefined) =>
      section === undefined ? null : section === 0 ? "足切りの後に参加" : `第${section}回の足切り`;
    return [
      ["順位", "ニックネーム", "チーム", "得点", "正解数", "回答時間（正解の合計・秒）", ...(cut ? ["脱落"] : [])],
      ...standings.individuals.map((entry) => [
        entry.rank,
        entry.nickname,
        entry.teamName,
        entry.score,
        entry.correct,
        entry.untimed ? null : seconds(entry.time),
        ...(cut ? [eliminated(entry.eliminatedIn)] : []),
      ]),
    ];
  }

  if (kind === "teams") {
    return [
      ["順位", "チーム", "得点", "人数"],
      ...standings.teams.map((team) => [team.rank, team.name, team.score, team.members]),
    ];
  }

  const header = config.questions.map(
    (question, index) => `第${index + 1}問（正解: ${answerText(question, question.answer)}）`,
  );

  const timeHeader = config.questions.map((_, index) => `第${index + 1}問 回答時間（秒）`);

  const tiebreakHeader = config.tiebreakQuestions.map(
    ({ answer, unit }, index) => `同点決勝の問題${index + 1}（正解: ${answer}${unit ? ` ${unit}` : ""}）`,
  );

  // 1チーム1回答は1チーム1行。回答・予想値に押した人を添える
  if (isSharedAnswer(config)) {
    const byId = new Map(participants.map((participant) => [participant.id, participant]));
    /** チームの回答（チームの誰かの行として1件だけ残る）と押した人 */
    const teamValue = (byParticipant: Map<string, number> | undefined, code: string) => {
      for (const [id, value] of byParticipant ?? []) {
        const by = byId.get(id);
        if (by?.teamCode === code) return { value, by: by.nickname };
      }
      return null;
    };
    return [
      ["チーム", ...header, ...timeHeader, ...tiebreakHeader],
      ...config.teams.map((team) => [
        team.name,
        ...config.questions.map((question, index) => {
          const found = teamValue(answers.get(index + 1), team.code);
          return found && `${answerText(question, found.value)}（${found.by}）`;
        }),
        ...config.questions.map((_, index) => {
          const found = teamValue(times.get(index + 1), team.code);
          return found && seconds(found.value);
        }),
        ...config.tiebreakQuestions.map((_, index) => {
          const found = teamValue(guesses.get(index + 1), team.code);
          return found && `${found.value}（${found.by}）`;
        }),
      ]),
    ];
  }

  // 回答の一覧。登録順に1人1行。通常の問題の右に、同点決勝の予想値を並べる
  // （チーム戦の予想はチームで1つなので、送った人の行にだけ入る）
  const teamNames = new Map(config.teams.map((team) => [team.code, team.name]));
  return [
    [
      "ニックネーム",
      "チーム",
      ...header,
      ...timeHeader,
      ...tiebreakHeader,
    ],
    ...participants.map((participant) => [
      participant.nickname,
      teamNames.get(participant.teamCode ?? "") ?? null,
      ...config.questions.map((question, index) => {
        const choice = answers.get(index + 1)?.get(participant.id);
        return choice === undefined ? null : answerText(question, choice);
      }),
      ...config.questions.map((_, index) => {
        const time = times.get(index + 1)?.get(participant.id);
        return time === undefined ? null : seconds(time);
      }),
      ...config.tiebreakQuestions.map(
        (_, index) => guesses.get(index + 1)?.get(participant.id) ?? null,
      ),
    ]),
  ];
}

export const buildCsv = (kind: ExportKind, input: ExportInput): string => toCsv(rows(kind, input));
