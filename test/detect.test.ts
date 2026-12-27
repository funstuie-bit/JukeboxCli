import { describe, it, expect } from "vitest";
import {
  describePasteLink,
  detectInput,
  detectPasteLink,
  isLinkInput,
  siteFromUrl,
} from "../src/sources/detect";
import { ownerFromTrackUrl } from "../src/sources/enqueue-url";

describe("detectInput", () => {
  it("detects YouTube @handle links as profiles", () => {
    for (const input of [
      "https://www.youtube.com/@NASA",
      "https://youtube.com/@NASA",
      "youtube.com/@NASA",
      "https://m.youtube.com/@NASA/playlists",
      "https://music.youtube.com/@NASA",
      "YOUTUBE.COM/@NASA",
    ]) {
      expect(detectInput(input)).toEqual({
        ok: true,
        source: "youtube",
        kind: "profile",
        value: "NASA",
      });
    }
  });

  it("accepts legacy bare YouTube vanity paths as profiles", () => {
    expect(detectInput("youtube.com/somename")).toEqual({
      ok: true,
      source: "youtube",
      kind: "profile",
      value: "somename",
    });
  });

  it.each([
    ["https://www.youtube.com/watch?v=abc123", "track", "https://www.youtube.com/watch?v=abc123"],
    ["youtube.com/watch?v=abc123", "track", "https://youtube.com/watch?v=abc123"],
    ["https://youtu.be/abc123", "track", "https://www.youtube.com/watch?v=abc123"],
    ["https://youtube.com/shorts/xyz", "track", "https://youtube.com/shorts/xyz"],
    ["https://youtube.com/playlist?list=PLxyz", "collection", "https://youtube.com/playlist?list=PLxyz"],
  ] as const)("detects YouTube %s as a %s", (input, kind, value) => {
    expect(detectInput(input)).toEqual({ ok: true, source: "youtube", kind, value });
  });

  it("strips the radio mix from a YouTube watch link", () => {
    // A watch link with a radio/mix attached is still one video: the
    // &list=RD…&start_radio is dropped so yt-dlp never chases the endless mix.
    expect(
      detectInput(
        "https://www.youtube.com/watch?v=xxxxxxxxxxx&list=RDxxxxxxxxxxx&start_radio=1",
      ),
    ).toEqual({
      ok: true,
      source: "youtube",
      kind: "track",
      value: "https://www.youtube.com/watch?v=xxxxxxxxxxx",
    });
  });

  it("refuses raw YouTube channel links and site pages", () => {
    for (const input of [
      "https://www.youtube.com/channel/UCabc123",
      "https://youtube.com/c/somename",
      "https://youtube.com/user/somename",
      "https://www.youtube.com/",
      "https://youtube.com/playlist",
    ]) {
      expect(detectInput(input)).toMatchObject({ ok: false, source: "youtube" });
    }
  });

  it("detects SoundCloud profile links as profiles", () => {
    for (const input of [
      "https://soundcloud.com/somehandle",
      "soundcloud.com/somehandle/likes",
      "https://www.soundcloud.com/somehandle/sets/some-set",
      "https://m.soundcloud.com/somehandle",
    ]) {
      expect(detectInput(input)).toEqual({
        ok: true,
        source: "soundcloud",
        kind: "profile",
        value: "somehandle",
      });
    }
  });

  it("detects SoundCloud song links as single tracks", () => {
    expect(
      detectInput("https://soundcloud.com/artist-name/cool-song"),
    ).toEqual({
      ok: true,
      source: "soundcloud",
      kind: "track",
      value: "https://soundcloud.com/artist-name/cool-song",
    });
    expect(detectInput("soundcloud.com/lumen/some-track")).toEqual({
      ok: true,
      source: "soundcloud",
      kind: "track",
      value: "https://soundcloud.com/lumen/some-track",
    });
  });

  it("refuses SoundCloud site pages and short links", () => {
    for (const input of [
      "https://soundcloud.com/discover",
      "https://soundcloud.com/search?q=x",
      "https://soundcloud.com/",
      "https://on.soundcloud.com/abc",
    ]) {
      expect(detectInput(input)).toMatchObject({ ok: false, source: "soundcloud" });
    }
  });

  it.each([
    ["https://open.spotify.com/playlist/00000000000000000000AA", "collection", "https://open.spotify.com/playlist/00000000000000000000AA"],
    ["open.spotify.com/album/abc", "collection", "https://open.spotify.com/album/abc"],
    ["https://open.spotify.com/track/abc123xyz", "track", "https://open.spotify.com/track/abc123xyz"],
    ["spotify:track:abc123xyz012345678901", "track", "spotify:track:abc123xyz012345678901"],
    ["spotify:playlist:00000000000000000000AA", "collection", "spotify:playlist:00000000000000000000AA"],
    ["https://open.spotify.com/user/spotify", "profile", "spotify"],
    ["spotify:user:myname", "profile", "myname"],
  ] as const)("detects Spotify %s as a %s", (input, kind, value) => {
    expect(detectInput(input)).toEqual({ ok: true, source: "spotify", kind, value });
  });

  it("returns null for bare handles and unrecognized hosts", () => {
    expect(detectInput("somehandle")).toBeNull();
    expect(detectInput("@somehandle")).toBeNull();
    expect(detectInput("")).toBeNull();
    expect(detectInput("   ")).toBeNull();
    expect(detectInput("https://example.com/whatever")).toBeNull();
    expect(detectInput("bandcamp.com/artist")).toBeNull();
  });
});

describe("detectPasteLink", () => {
  it("rejects bare handles", () => {
    expect(detectPasteLink("lumen")).toEqual({
      ok: false,
      reason: "Not a link yet · paste a full URL.",
    });
    expect(isLinkInput("lumen")).toBe(false);
    expect(isLinkInput("https://soundcloud.com/a/b")).toBe(true);
  });

  it("downloads known single-track links into their source folder", () => {
    expect(detectPasteLink("https://youtu.be/abc123")).toEqual({
      ok: true,
      action: "download",
      source: "youtube",
      url: "https://www.youtube.com/watch?v=abc123",
    });
    expect(detectPasteLink("https://soundcloud.com/artist/cool-song")).toEqual({
      ok: true,
      action: "download",
      source: "soundcloud",
      url: "https://soundcloud.com/artist/cool-song",
    });
  });

  it("downloads unknown hosts as generic Links", () => {
    expect(detectPasteLink("https://bandcamp.com/artist/track")).toEqual({
      ok: true,
      action: "download",
      source: "link",
      url: "https://bandcamp.com/artist/track",
    });
    expect(siteFromUrl("https://www.tiktok.com/@x/video/1")).toBe("tiktok.com");
  });

  function expectRejected(input: string, source: string) {
    expect(detectPasteLink(input)).toMatchObject({ ok: false, source });
  }

  it.each([
    ["https://youtube.com/@NASA", "youtube"],
    ["soundcloud.com/somehandle/likes", "soundcloud"],
    ["https://open.spotify.com/user/spotify", "spotify"],
  ])("rejects a pasted profile link %s", expectRejected);

  it.each([
    ["https://open.spotify.com/playlist/00000000000000000000AA", "spotify"],
    ["open.spotify.com/album/abc", "spotify"],
    ["https://youtube.com/playlist?list=PLxyz", "youtube"],
  ])("rejects a pasted playlist or album link %s", expectRejected);

  it("surfaces known-host pages it can't use instead of falling through", () => {
    // A raw channel link must never flat-download a whole channel into Links/.
    expect(
      detectPasteLink("https://www.youtube.com/channel/UCabc"),
    ).toMatchObject({ ok: false, source: "youtube" });
    expect(detectPasteLink("https://soundcloud.com/discover")).toMatchObject({
      ok: false,
      source: "soundcloud",
    });
  });

  it("accepts SoundCloud short links and lets yt-dlp resolve them", () => {
    expect(detectPasteLink("https://on.soundcloud.com/abc")).toEqual({
      ok: true,
      action: "download",
      source: "soundcloud",
      url: "https://on.soundcloud.com/abc",
    });
  });
});

describe("describePasteLink", () => {
  it("previews known sources with their destination folder", () => {
    expect(describePasteLink("https://youtu.be/abc123")).toEqual({
      tone: "download",
      text: "YouTube song · saves to YouTube/Singles",
    });
    expect(
      describePasteLink("https://soundcloud.com/lumen/some-track"),
    ).toEqual({
      tone: "download",
      text: "SoundCloud song · saves to SoundCloud/lumen/Singles",
    });
    expect(describePasteLink("spotify:track:abc123xyz012345678901")).toEqual({
      tone: "download",
      text: "Spotify song · saves to Spotify/…",
    });
    expect(describePasteLink("https://on.soundcloud.com/abc")).toEqual({
      tone: "download",
      text: "SoundCloud link · saves to SoundCloud/…",
    });
  });

  it("previews unknown hosts as Links/<site>", () => {
    expect(describePasteLink("https://www.tiktok.com/@x/video/1")).toEqual({
      tone: "download",
      text: "One song · saves to Links/tiktok.com",
    });
  });

  it("warns on profile and playlist links", () => {
    expect(describePasteLink("https://youtube.com/@NASA")).toMatchObject({
      tone: "warn",
    });
    expect(
      describePasteLink("https://youtube.com/playlist?list=PLxyz"),
    ).toMatchObject({ tone: "warn" });
  });

  it("warns on unusable known-host pages and guides on non-links", () => {
    expect(
      describePasteLink("https://www.youtube.com/channel/UCabc"),
    ).toMatchObject({ tone: "warn" });
    expect(describePasteLink("lumen")).toEqual({
      tone: "dim",
      text: "Not a link yet · paste a full URL.",
    });
    expect(describePasteLink("")).toBeNull();
  });
});

describe("ownerFromTrackUrl", () => {
  it("reads the artist from SoundCloud track URLs only", () => {
    expect(
      ownerFromTrackUrl("soundcloud", "https://soundcloud.com/Lumen/some-track"),
    ).toBe("lumen");
    // YouTube watch/shorts paths carry no owner: "watch" must never become
    // a folder (the old YouTube/watch/Singles bug).
    expect(
      ownerFromTrackUrl("youtube", "https://www.youtube.com/watch?v=abc123"),
    ).toBeUndefined();
    expect(
      ownerFromTrackUrl("youtube", "https://youtube.com/shorts/xyz"),
    ).toBeUndefined();
    expect(
      ownerFromTrackUrl("spotify", "https://open.spotify.com/track/abc"),
    ).toBeUndefined();
    expect(
      ownerFromTrackUrl("link", "https://bandcamp.com/a/b"),
    ).toBeUndefined();
  });
});
