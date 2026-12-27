import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  detectAndAuthServer,
  MediaServerClient,
  MediaServerStore,
  normaliseServerUrl,
  remoteItemToTrack,
} from "../src/sources/media-server";
import { parseItunesDuration, PodcastStore } from "../src/sources/podcasts";

const input = { url: "https://example.test/music", username: "Listener", passwordOrApiKey: "fixture" };
const server = { id: "srv", url: input.url, username: input.username, kind: "jellyfin" as const, name: "Test", token: "fixture" };

describe("media server sign-in", () => {
  it.each(["?key=private", "#private", "?", "#"])("rejects %s before connection and serialization", suffix => {
    const url = input.url + suffix;
    expect(() => normaliseServerUrl(url)).toThrow(/query/);
    expect(() => remoteItemToTrack({ ...server, url }, { id: "1", title: "Test" })).toThrow(/query/);
  });

  it("retains valid restored servers alongside invalid URLs", async ({ onTestFinished }) => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "source-urls-"));
    onTestFinished(() => rm(dir, { recursive: true, force: true }));
    const file = path.join(dir, "servers.json");
    const servers = ["?key=private", "#private", "/"].map(suffix => ({ ...server, url: input.url + suffix }));
    await writeFile(file, JSON.stringify({ version: 1, servers }));
    expect((await MediaServerStore.load(file)).all()).toEqual([server]);
  });

  it.each([200, 404])("keeps explicit Jellyfin on a failed probe (%i)", async status => {
    const fetcher = vi.fn(async () => Response.json({}, { status }));
    await expect(detectAndAuthServer({ ...input, kind: "jellyfin" }, undefined, fetcher)).rejects.toThrow(/Jellyfin/);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  function keyResponses(users: unknown) {
    return vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ ServerName: "Test" }))
      .mockResolvedValueOnce(new Response(null, { status: 401 }))
      .mockResolvedValueOnce(Response.json(users));
  }

  it.each([
    { users: {} }, { users: [] }, { users: [null, { Name: 123 }] },
    { users: [{ Name: "Other", Id: "unrelated" }] },
    { users: [null, { Name: "Listener", Id: "1" }] },
    { users: [{ Name: "Listener", Id: " " }] },
  ])("rejects a missing or invalid API key user ($users)", async ({ users }) => {
    const fetcher = keyResponses(users);
    await expect(detectAndAuthServer(input, undefined, fetcher)).rejects.toThrow(/username/);
    expect(fetcher).toHaveBeenCalledTimes(3);
  });

  it("uses only the matching account and escapes its ID on user-specific routes", async () => {
    const fetcher = keyResponses([{ Name: "Other", Id: "first" }, { Name: "LISTENER", Id: "a/b" }]);
    const config = await detectAndAuthServer(input, undefined, fetcher);
    expect(config.userId).toBe("a/b");
    fetcher.mockImplementation(async () => Response.json({
      Items: [{ Id: "1", Name: "Test", Artists: ["A", "B"], RunTimeTicks: 21_000_000 }],
    }));
    const client = new MediaServerClient(config, fetcher);
    const [album] = await client.listAlbums();
    expect(album?.subtitle).toBe("");
    expect((await client.listArtistAlbums("artist"))[0]?.subtitle).toBeUndefined();
    await client.listPlaylists();
    const tracks = await client.getCollectionTracks(album!);
    const search = await client.searchTracks("song");
    for (const list of [tracks, search]) expect(list[0]).toMatchObject({ artist: "A, B", durationSec: 2 });
    for (const [url] of fetcher.mock.calls.slice(3)) expect(url).toContain("/music/Users/a%2Fb/Items?");
  });

  it("withholds the provider's authentication details", async () => {
    const fetcher = async () => Response.json({ "subsonic-response": { status: "failed", error: { message: "private" } } });
    await expect(detectAndAuthServer({ ...input, kind: "subsonic" }, undefined, fetcher))
      .rejects.toThrow(/^Subsonic\/Navidrome authentication failed\.$/);
  });
});

it("reports failed writes and persists subsequent server and subscription changes", async ({ onTestFinished }) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "source-writes-"));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const parent = path.join(dir, "blocked");
  await writeFile(parent, "");
  const serverFile = path.join(parent, "servers.json");
  const podcastFile = path.join(parent, "podcasts.json");
  const servers = await MediaServerStore.load(serverFile);
  const podcasts = await PodcastStore.load(podcastFile);
  const show = { feedUrl: "https://example.test/feed", title: "Show" };
  const changed = vi.fn();
  servers.onChange(changed);
  podcasts.onChange(changed);
  servers.upsert(server);
  podcasts.subscribe(show);
  await expect(servers.flush()).rejects.toThrow();
  await expect(podcasts.flush()).rejects.toThrow();
  await rm(parent);
  servers.upsert(server);
  podcasts.subscribe(show);
  await Promise.all([servers.flush(), podcasts.flush()]);
  expect(changed).toHaveBeenCalledTimes(4);
  expect((await stat(serverFile)).mode & 0o777).toBe(0o600);
  expect((await MediaServerStore.load(serverFile)).all()).toEqual([server]);
  expect((await PodcastStore.load(podcastFile)).isSubscribed(show.feedUrl)).toBe(true);
});

it("applies the same positive seven-day bound to all duration formats", () => {
  for (const raw of ["1:", ":34", "1::12", "00:99", "1:60:00", "0:0", "9999:59:59", "168:00:01", "604801"]) {
    expect(parseItunesDuration(raw)).toBeUndefined();
  }
  for (const raw of ["604800", "10080:00", "168:00:00"]) expect(parseItunesDuration(raw)).toBe(604800);
});
