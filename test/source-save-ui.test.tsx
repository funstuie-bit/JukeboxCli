import { expect, it, vi } from "vitest";
import { makeStore } from "../scripts/fake-data";
import { MediaServerStore } from "../src/sources/media-server";
import { PodcastStore } from "../src/sources/podcasts";
import { Podcasts } from "../src/ui/sections/Podcasts";
import { Servers } from "../src/ui/sections/Servers";
import { StoreContext } from "../src/ui/store";
import { act, press, renderReady } from "./ink-input";

it("waits for the subscription write before reporting removal and hides filesystem errors", async () => {
  const podcasts = PodcastStore.empty();
  podcasts.subscribe({ title: "Fixture", feedUrl: "https://example.test/feed" });
  const pending = Promise.withResolvers<void>();
  vi.spyOn(podcasts, "flush").mockReturnValue(pending.promise);
  const store = makeStore({ region: "content", podcasts });
  const view = await renderReady(<StoreContext.Provider value={store}><Podcasts /></StoreContext.Provider>);
  await press(view, "x");
  expect(view.lastFrame()).not.toContain("Removed");
  await act(async () => { pending.reject(Error("private path")); });
  expect(view.lastFrame()).toContain("Could not save subscriptions");
  expect(view.lastFrame()).not.toContain("private path");
});

it("warns when server credentials could remain on disk", async () => {
  const mediaServers = MediaServerStore.empty();
  mediaServers.upsert({ id: "1", url: "https://example.test", name: "Fixture", kind: "jellyfin", username: "user", token: "fixture" });
  vi.spyOn(mediaServers, "flush").mockRejectedValue(Error("private path"));
  const store = makeStore({ region: "content", mediaServers });
  const view = await renderReady(<StoreContext.Provider value={store}><Servers /></StoreContext.Provider>);
  await press(view, "x");
  expect(view.lastFrame()).toContain("Could not save removal");
  expect(view.lastFrame()).not.toContain("private path");
});
