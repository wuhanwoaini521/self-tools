/**
 * 历史脉络展开的有限并发加载器（纯函数，无 React 依赖）。
 *
 * 展开脉络需要为每个时期取一次详情。一次性放任几十个请求会挤占本地后端，
 * 串行又太慢；这里用固定并发窗口按完成顺序回调，让调用方可以渐进渲染。
 */
export const LINEAGE_LOAD_CONCURRENCY = 6;

export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
  onResult?: (result: R, item: T, index: number) => void,
): Promise<R[]> {
  if (!items.length) return [];
  const limit = Math.max(
    1,
    Math.min(Math.floor(concurrency) || 1, items.length),
  );
  const results = new Array<R>(items.length);
  let cursor = 0;
  const run = async () => {
    while (cursor < items.length) {
      const index = cursor;
      cursor += 1;
      const result = await worker(items[index], index);
      results[index] = result;
      onResult?.(result, items[index], index);
    }
  };
  await Promise.all(Array.from({ length: limit }, () => run()));
  return results;
}
