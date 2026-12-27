/** Run at most limit visits at once and keep results in input order. */
export async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  visit: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (!Number.isInteger(limit) || limit < 1) throw new RangeError("Expected a positive integer limit");
  const results = new Array<R>(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const i = next++;
      results[i] = await visit(items[i]!, i);
    }
  }
  await Promise.all(Array.from({ length: Math.min(items.length, limit) }, worker));
  return results;
}
