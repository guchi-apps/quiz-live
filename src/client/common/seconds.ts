/** 回答時間（ミリ秒）を「2.34秒」の形にする。小数2桁（CSVと同じ） */
export const formatSeconds = (ms: number): string => `${(ms / 1000).toFixed(2)}秒`;
