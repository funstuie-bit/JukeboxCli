import { afterEach, expect, it, vi } from "vitest";
vi.mock("youtubei.js", () => ({ Log: { setLevel() {}, Level: { ERROR: 0 } }, Innertube: {
  create: async (options: { fetch: typeof fetch }) => {
    return { music: { search: async (query: string) => {
      await options.fetch(`https://example.com/${query}`);
      return { contents: [], has_continuation: false };
    } } };
  },
} }));
import { searchMusic, searchPage } from "../src/sources/music";
afterEach(() => vi.unstubAllGlobals());
it("cancels one online search without cancelling another concurrent consumer", async () => {
  const signals = new Map<string, AbortSignal>();
  let complete!: (response: Response) => void;
  vi.stubGlobal("fetch", vi.fn((url, init) => new Promise<Response>((resolve, reject) => {
    const query = new URL(url).pathname;
    signals.set(query, init.signal);
    init.signal.addEventListener("abort", () => reject(Error("aborted")), { once: true });
    if (query === "/other") complete = resolve;
  })));
  const controller = new AbortController();
  const first = searchMusic("slow", "song", controller.signal);
  const other = searchMusic("other", "song");
  await vi.waitFor(() => expect(signals.size).toBe(2));
  controller.abort();
  await expect(first).rejects.toThrow("aborted");
  expect(signals.get("/slow")!.aborted).toBe(true);
  expect(signals.get("/other")!.aborted).toBe(false);
  complete(Response.json({}));
  await expect(other).resolves.toMatchObject({ title: "other", items: [] });
});
it("refuses a cancelled continuation before asking the provider", () => {
  const getContinuation = vi.fn();
  const page = searchPage({ contents: [], has_continuation: true, getContinuation }, "song", "fixture");
  const c = new AbortController(); c.abort();
  expect(() => page.more!(c.signal)).toThrow(); expect(getContinuation).not.toHaveBeenCalled();
});
