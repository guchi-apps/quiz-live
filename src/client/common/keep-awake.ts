/**
 * 効果音の頭が欠けないように、出力を起こしておく。無音のあと最初の音は、端末やスピーカーが
 * 復帰する間の分が聞こえないため、聞こえない大きさの雑音を流し続ける。`context.close()`で止まる
 */
const LEVEL = 0.0005;

export function keepAwake(context: AudioContext) {
  // 全部0や一定の値は、無音とみなされて出力が休むことがある
  const buffer = context.createBuffer(1, context.sampleRate, context.sampleRate);
  const samples = buffer.getChannelData(0);
  for (let i = 0; i < samples.length; i++) samples[i] = (Math.random() * 2 - 1) * LEVEL;
  const source = context.createBufferSource();
  source.buffer = buffer;
  source.loop = true;
  source.connect(context.destination);
  source.start();
}
