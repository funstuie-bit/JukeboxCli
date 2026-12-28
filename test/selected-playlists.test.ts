import { describe, expect, it } from "vitest";
import { selectedPlaylists } from "../src/download/selected-playlists";

const lists = Array.from({ length: 100 }, (_, i) =>
  Object.freeze({ id: String(i), title: "List " + i, url: "https://example.invalid/" + i }),
);

describe("matching playlist selections", () => {
  it("keeps the first source match, repeated picks and search order across the cutoff", () => {
    const source = Object.freeze([...lists, { ...lists[4]!, title: "Duplicate" }]);
    for (const size of [0, 1, 16, 17, 100]) {
      const ids = Object.freeze(Array.from({ length: size }, (_, i) =>
        ["4", "99", "missing", "4", "0"][i % 5]!,
      ));
      const expected = ids.filter((id) => id !== "missing").map((id) => lists[Number(id)]);
      const result = selectedPlaylists(source, ids);
      expect(result).toHaveLength(expected.length);
      result.forEach((item, i) => expect(item).toBe(expected[i]));
    }
  });

  it("visits the account once when downloading all playlists", () => {
    let visits = 0;
    const source = lists.map((list) => ({
      ...list,
      get id() { visits++; return list.id; },
    }));
    const result = selectedPlaylists(source, lists.map((list) => list.id));
    expect(visits).toBe(lists.length);
    expect(result).toHaveLength(source.length);
    expect(result.every((item, i) => item === source[i])).toBe(true);
  });

  it("handles missing IDs and new results from the same account", () => {
    const ids = Array(25).fill("1");
    expect(selectedPlaylists([], ids)).toEqual([]);
    expect(selectedPlaylists(lists, ids)[0]).toBe(lists[1]);
    const updated = { ...lists[1]!, title: "New title" };
    expect(selectedPlaylists([updated], ids)[0]).toBe(updated);
  });
});
