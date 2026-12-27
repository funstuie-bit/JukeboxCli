import { expect, it } from "vitest";
import { mapLimit } from "../src/util/map-limit";

it("keeps input order and starts the next visit as soon as one slot opens", async () => {
  const starts: number[] = [];
  let release!: () => void;
  const first = new Promise<void>(resolve => { release = resolve; });
  const results = await mapLimit(["A", "B", "C"], 2, async (item, i) => {
    starts.push(i);
    if (i === 0) await first;
    if (i === 2) release();
    return item + i;
  });
  expect(starts).toEqual([0, 1, 2]);
  expect(results).toEqual(["A0", "B1", "C2"]);
});

it("handles empty input, rejects bad limits and propagates visit failures", async () => {
  await expect(mapLimit([], 2, async () => 0)).resolves.toEqual([]);
  await expect(mapLimit([1], 0, async x => x)).rejects.toThrow(RangeError);
  await expect(mapLimit([1], 2, async () => { throw new Error("failed"); })).rejects.toThrow("failed");
});
