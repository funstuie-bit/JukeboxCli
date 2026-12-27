// Offline, generated fixtures only. Use the same Node version and flags for both revisions.
import { createHash } from "node:crypto";
import { cleanup, render } from "ink-testing-library";
import { makeFakePlayback, makeStore, PLACEHOLDER_TRACKS } from "./fake-data";
import { StoreContext } from "../src/ui/store";
import { ListeningQueue, queueRow } from "../src/ui/views/ListeningQueue";
import { videoRow } from "../src/ui/sections/Discover";

const width = 120;
const height = 38;
const visible = height - 4;

// Include the rendered text in a checksum, outside the timed region.
function bench(label: string, draw: (start: number) => string) {
  const times: number[] = [];
  const hash = createHash("sha256");
  for (let i = 0; i < 25; i++) {
    const start = performance.now();
    const text = draw(i);
    const elapsed = performance.now() - start;
    if (i >= 4) times.push(elapsed);
    hash.update(text);
  }
  const median = times.sort((a, b) => a - b)[10]!;
  console.log(label, median.toFixed(3), "ms median", hash.digest("hex").slice(0, 12));
}

for (const [size, artist, name] of [
  [100, "Music Band", "Songs from the Island - Live at Sun Street Studios"],
  [100, "Music Band • 夕陽樂隊", "Échos du soir — Songs from the Island · Live at Sun Street Studios"],
  [100_000, "Music Band • 夕陽樂隊", "Échos du soir — Songs from the Island · Live at Sun Street Studios"],
] as const) {
  const list = Array.from({ length: size }, (_, i) => ({
    ...PLACEHOLDER_TRACKS[0]!, id: String(i), artist, title: name + " #" + i,
  }));
  const label = `${size} tracks (${artist})`;
  bench(label + " queue formatting", start => list.slice(start, start + visible)
    .map(t => queueRow(t.artist, t.title, "3:52", width, "  ", "FILE")).join("\n"));
  const playback = makeFakePlayback({ track: list[0]!, list });
  const store = makeStore({ playback, cols: width, listRows: height });
  store.config.artworkColours = false;
  const node = () => <StoreContext.Provider value={store}>
    <ListeningQueue width={width} height={height} active />
  </StoreContext.Provider>;
  const view = render(node());
  Object.defineProperty(view.stdout, "columns", { value: width });
  try {
    bench(label + " Ink redraw", () => {
      view.rerender(node());
      return view.lastFrame()!;
    });
  } finally {
    cleanup();
  }
}

const longTitle = "A much longer track title than usual, with guest musicians, recorded at the Arena in 1999 (2026 reissue)";
bench("Clipped ASCII queue formatting", start => Array.from({ length: visible }, (_, i) =>
  queueRow("The Very Crowded Orchestra", longTitle + (start + i), "5:10", width, "  ", "FILE")).join("\n"));

const videos = Array.from({ length: 100 }, (_, i) => ({
  id: String(i), kind: "video" as const, published: "3 months ago", views: "38K views",
  title: `Interview ${i} with the band: the latest from the world tour, rehearsals and what's coming next`,
}));
bench("Discover video formatting", start => videos.slice(start, start + visible)
  .map(item => videoRow(item, width, false)).join("\n"));
