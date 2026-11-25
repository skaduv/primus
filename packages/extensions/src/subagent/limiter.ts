// 每个会话同时运行的子 Agent 数量限制：超出的按先来后到排队；排队中被停止的直接退出队列。

export interface Limiter {
  /** 拿到空位后兑现，返回释放函数；排队中 signal 中止时以 AbortError 拒绝 */
  acquire: (signal?: AbortSignal) => Promise<() => void>;
  readonly running: () => number;
  readonly queued: () => number;
}

export function createLimiter(max: () => number): Limiter {
  let running = 0;
  const queue: { start: () => void; signal?: AbortSignal; onAbort: () => void }[] = [];
  const pump = () => {
    while (queue.length && running < Math.max(1, max())) {
      const next = queue.shift();
      if (!next) break;
      next.signal?.removeEventListener("abort", next.onAbort);
      running += 1;
      next.start();
    }
  };
  const release = () => {
    let done = false;
    return () => {
      if (done) return;
      done = true;
      running -= 1;
      pump();
    };
  };
  return {
    acquire: (signal) =>
      new Promise((resolve, reject) => {
        if (signal?.aborted) {
          reject(new DOMException("aborted", "AbortError"));
          return;
        }
        const entry = {
          start: () => resolve(release()),
          ...(signal ? { signal } : {}),
          onAbort: () => {
            const i = queue.indexOf(entry);
            if (i !== -1) queue.splice(i, 1);
            reject(new DOMException("aborted", "AbortError"));
          },
        };
        signal?.addEventListener("abort", entry.onAbort, { once: true });
        queue.push(entry);
        pump();
      }),
    running: () => running,
    queued: () => queue.length,
  };
}
