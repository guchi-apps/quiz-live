/** `intervalMs`に1回まで`run`を呼ぶ。間引いた分は、間隔が空いた時点でまとめて1回呼ぶ。 */
export class Throttle {
  private last = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly intervalMs: number,
    private readonly run: () => void,
  ) {}

  request(): void {
    if (this.timer !== undefined) return;
    // すぐ呼ばず一拍置くことで、呼び出し元の返信が先に届き、同時の変化もまとまる
    const wait = Math.max(0, this.last + this.intervalMs - Date.now());
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.last = Date.now();
      this.run();
    }, wait);
  }
}
