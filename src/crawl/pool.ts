/** Runs a task on every item with limited concurrency. */
export async function forEachLimit<T>(items: Iterable<T>, concurrency: number, task: (item: T) => Promise<void>): Promise<void> {
  const iterator = items[Symbol.iterator]();
  const worker = async () => {
    for (let item = iterator.next(); !item.done; item = iterator.next()) await task(item.value);
  };
  await Promise.all(Array.from({ length: Math.max(1, concurrency) }, worker));
}

/** Spaces the requests of a whole crawl: each call waits for its turn. */
export function pacer(delayMs: number): () => Promise<void> {
  let next = Date.now();
  return async () => {
    if (!delayMs) return;
    const wait = next - Date.now();
    next = Math.max(next, Date.now()) + delayMs;
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
  };
}
