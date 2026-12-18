/**
 * 进程内并发闸。单进程所以不用文件信号量 —— 这是换 TS 之后白捡的一处简化。
 *
 * （以前这里还有个 Store 管每个会话的水位，改成一趟全局搜索之后就不需要了：
 *   "查到哪了"只有一个游标，存在 db 的 meta 表里。）
 */
export class Pool {
  private running = 0;
  private readonly waiters: Array<() => void> = [];
  private max: number;

  constructor(max: number) {
    this.max = max;
  }

  /** 排队时取消就直接出队，返回 false 表示没拿名额，不用 release。 */
  async acquire(signal?: AbortSignal): Promise<boolean> {
    if (signal?.aborted) return false;
    if (this.running < this.max) { this.running++; return true; }
    return new Promise<boolean>((resolve) => {
      const grant = () => {
        signal?.removeEventListener('abort', cancel);
        resolve(true);
      };
      const cancel = () => {
        this.waiters.splice(this.waiters.indexOf(grant), 1);
        resolve(false);
      };
      this.waiters.push(grant);
      signal?.addEventListener('abort', cancel, { once: true });
    });
  }

  /** 名额直接交给排队的（running 不变）；调小过上限、还超着的时候就不交，先降下来 */
  release(): void {
    const next = this.running <= this.max ? this.waiters.shift() : undefined;
    if (next) next();
    else this.running--;
  }

  /** web UI 改并发上限时热更新。调大立刻放排队的进来；调小不掐在跑的，等它们自然还名额 */
  resize(max: number): void {
    this.max = max;
    while (this.running < this.max && this.waiters.length) { this.running++; this.waiters.shift()!(); }
  }
}
