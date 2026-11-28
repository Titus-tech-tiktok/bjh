/**
 * 通用并发队列调度器：最多 limit 个任务同时执行，其余排队等待。
 * 服务于 apiConcurrency（API 并发）与 ffmpegConcurrency（FFmpeg 渲染并发）。
 */
export async function runWithConcurrency<T>(
  tasks: (() => Promise<T>)[],
  limit: number
): Promise<void> {
  const maxWorkers = Math.max(1, limit);
  let cursor = 0;

  const worker = async () => {
    while (cursor < tasks.length) {
      const index = cursor++;
      await tasks[index]();
    }
  };

  await Promise.all(
    Array.from({ length: Math.min(maxWorkers, tasks.length) }, () => worker())
  );
}
