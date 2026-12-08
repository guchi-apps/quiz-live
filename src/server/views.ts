/**
 * 役割ごとに送る内容を作る。何を誰に見せるかはこのファイルで決まる
 * （正解を参加者・スクリーンへ早く送らないことも含む）。
 */
import type { EventConfig, Question } from "../shared/config";
import {
  REVEAL_BARS_MS,
  type AdminState,
  type EventState,
  type Phase,
  type PlayerSelf,
  type PlayerState,
  type QuestionView,
  type RankingView,
  type RevealView,
  type Role,
  type ScreenState,
} from "../shared/protocol";
import type { Standings } from "./scoring";

/** 司会用画面に出す順位の人数 */
const ADMIN_RANKING_SIZE = 15;

export interface Progress {
  phase: Phase;
  /** 今の問題の番号（1始まり）。待機中・ランキングは`null` */
  number: number | null;
  /** 出題の通し番号。リセットしても戻さない */
  round: number;
  startedAt: number;
  /** 猶予時間を含めた締め切りの時刻 */
  deadline: number;
  lastAnswerAt: number | null;
  /** 正解発表を始めた時刻。この項目より前に保存した進行には無い */
  revealedAt?: number;
  asked: number[];
  revealed: number[];
}

export interface Participant {
  id: string;
  nickname: string;
  teamCode: string | null;
}

export interface Snapshot {
  now: number;
  config: EventConfig | null;
  /** データを削除した大会 */
  ended: boolean;
  progress: Progress;
  participants: Map<string, Participant>;
  /** 今の問題の回答（参加者ID → 選択肢） */
  answers: Map<string, number>;
  /** 問題の番号 → 回答数 */
  answeredByQuestion: Map<number, number>;
  standings: Standings;
  connections: Record<Role, number>;
  /** アクセスキーを決めていなければ`null` */
  accessPass: string | null;
}

function currentQuestion({ config, progress }: Snapshot): Question | null {
  if (progress.number === null) return null;
  return config?.questions[progress.number - 1] ?? null;
}

function questionView(snapshot: Snapshot): QuestionView | null {
  const { config, progress, now } = snapshot;
  const question = currentQuestion(snapshot);
  if (!config || !question) return null;

  const open = progress.phase === "question";
  const limitAt = progress.startedAt + question.seconds * 1000;
  return {
    round: progress.round,
    number: progress.number!,
    total: config.questions.length,
    text: question.q,
    choices: question.choices,
    points: question.points,
    seconds: question.seconds,
    allowChange: config.allowChange,
    remainingMs: open ? Math.max(0, limitAt - now) : 0,
    graceRemainingMs: open ? Math.max(0, progress.deadline - Math.max(now, limitAt)) : 0,
  };
}

function choiceCounts(snapshot: Snapshot, question: Question): number[] {
  const counts = question.choices.map(() => 0);
  for (const choice of snapshot.answers.values()) {
    if (counts[choice - 1] !== undefined) counts[choice - 1]! += 1;
  }
  return counts;
}

function revealView(snapshot: Snapshot): RevealView | null {
  const question = currentQuestion(snapshot);
  const { config, progress, now } = snapshot;
  if (progress.phase !== "reveal" || !config || !question) return null;
  // この項目より前に読み込んだ設定には無い
  const delayMs = (config.revealDelaySeconds ?? 3) * 1000;
  return {
    answer: question.answer,
    note: question.note,
    counts: choiceCounts(snapshot, question),
    highlightInMs: Math.max(0, (progress.revealedAt ?? 0) + REVEAL_BARS_MS + delayMs - now),
  };
}

function rankingView({ config, progress, standings }: Snapshot, size: number): RankingView {
  return {
    entries: standings.individuals
      .slice(0, size)
      .map(({ participantId: _, ...entry }) => entry),
    teams: config?.mode === "team" ? standings.teams : null,
    final: config !== null && progress.revealed.length === config.questions.length,
  };
}

function playerSelf(snapshot: Snapshot, participantId: string | null): PlayerSelf | null {
  const me = participantId === null ? undefined : snapshot.participants.get(participantId);
  if (!me) return null;

  const team = snapshot.config?.teams.find(({ code }) => code === me.teamCode);
  const { phase } = snapshot.progress;
  const mine =
    phase === "reveal" || phase === "ranking"
      ? snapshot.standings.individuals.find((entry) => entry.participantId === me.id)
      : undefined;
  return {
    nickname: me.nickname,
    team: team ? { name: team.name, color: team.color } : null,
    answer: snapshot.answers.get(me.id) ?? null,
    standing: mine
      ? {
          rank: mine.rank,
          total: snapshot.standings.individuals.length,
          score: mine.score,
          correct: mine.correct,
        }
      : null,
  };
}

export function buildState(
  snapshot: Snapshot,
  role: Role,
  participantId: string | null = null,
  /** 司会がアクセスキーで入っている（管理キーではない） */
  viaAccessKey = false,
): EventState {
  const { config, progress } = snapshot;
  const base = {
    phase: progress.phase,
    configured: config !== null,
    ...(snapshot.ended ? { ended: true } : {}),
    title: config?.title ?? "",
    mode: config?.mode ?? "individual",
    participantCount: snapshot.participants.size,
    question: questionView(snapshot),
    reveal: revealView(snapshot),
    ranking:
      config && progress.phase === "ranking" ? rankingView(snapshot, config.rankingSize) : null,
  } as const;

  if (role === "player") {
    const me = playerSelf(snapshot, participantId);
    return { ...base, role, me, teams: me ? [] : (config?.teams ?? []) } satisfies PlayerState;
  }

  if (role === "screen") {
    return {
      ...base,
      role,
      teams: config?.teams ?? [],
      answeredCount: snapshot.answers.size,
    } satisfies ScreenState;
  }

  const question = currentQuestion(snapshot);
  return {
    ...base,
    role,
    hasAccessKey: snapshot.accessPass !== null,
    accessPass: viaAccessKey ? snapshot.accessPass : null,
    canSetAccessKey: !viaAccessKey,
    teams: config?.teams ?? [],
    connections: snapshot.connections,
    answeredCount: snapshot.answers.size,
    current: question
      ? { answer: question.answer, counts: choiceCounts(snapshot, question) }
      : null,
    lastAnswerAgoMs:
      question && progress.lastAnswerAt !== null ? snapshot.now - progress.lastAnswerAt : null,
    ranking: rankingView(snapshot, ADMIN_RANKING_SIZE),
    questions: (config?.questions ?? []).map((item, index) => ({
      number: index + 1,
      text: item.q,
      choices: item.choices,
      answer: item.answer,
      points: item.points,
      seconds: item.seconds,
      note: item.note,
      answeredCount: snapshot.answeredByQuestion.get(index + 1) ?? 0,
      asked: progress.asked.includes(index + 1),
      revealed: progress.revealed.includes(index + 1),
    })),
    tiebreakQuestions: config?.tiebreakQuestions ?? [],
  } satisfies AdminState;
}
