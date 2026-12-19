/** 回答時間（ミリ秒）を「2.34秒」の形にする。小数2桁（CSVと同じ） */
export const formatSeconds = (ms: number): string => `${(ms / 1000).toFixed(2)}秒`;

/** 正解した問題の回答時間の合計。正解が0問なら合計するものが無いので「—」（司会の一覧と同じ） */
export const formatTotalSeconds = (ms: number, correct: number): string => (correct === 0 ? "—" : formatSeconds(ms));

/** 残りがこの秒数以下になったら、残り時間を赤くする（スクリーンと参加者画面で共通） */
export const TIMER_LOW_SECONDS = 5;
