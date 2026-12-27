import { describe, expect, it } from "vitest";
import { detectInput, detectPasteLink, isLinkInput } from "../src/sources/detect";
import { ownerFromTrackUrl } from "../src/sources/enqueue-url";
import { normalizeHandle } from "../src/sources/handle";
import { persistDecision } from "../src/sources/persist-handle";
import { makeSoundcloud } from "../src/sources/soundcloud";

describe("source URL components", () => {
  it.each(["?si=foo", "#one", "?next=/sets/example"])("keeps %s out of the SoundCloud path", suffix => {
    const input = "soundcloud.com/user1" + suffix;
    expect(detectInput(input)).toMatchObject({ kind: "profile", value: "user1" });
    expect(detectPasteLink(input).ok).toBe(false);
    expect(makeSoundcloud(input).owner).toBe("user1");
    expect(persistDecision("soundcloud", input)).toEqual({ persist: true, value: "user1" });
  });

  it("normalizes mixed-case URL schemes consistently", () => {
    const url = "HTTPS://YOUTUBE.COM/@Demo";
    expect(normalizeHandle(url)).toBe("Demo");
    expect(isLinkInput(url)).toBe(true);
    expect(persistDecision("youtube", url)).toEqual({ persist: true, value: "Demo" });
    expect(detectPasteLink(url).ok).toBe(false);
  });

  it.each([
    "youtu.be/?si=1", "youtu.be/#demo", "youtube.com/watch", "youtube.com/watch?v=",
    "youtube.com/watch?prev=word", "youtube.com/watch#v=1", "youtube.com/playlist?mylist=x",
    "youtube.com/playlist?list=", "open.spotify.com/?redirect=/track/example",
  ])("requires a real resource ID for %s", input => {
    expect(detectInput(input)?.ok).toBe(false);
    expect(detectPasteLink(input).ok).toBe(false);
  });

  it("ignores lookalike video parameters on playlists", () => {
    const input = "youtube.com/playlist?list=abc&prev=q";
    expect(detectInput(input)).toMatchObject({ kind: "collection" });
    expect(detectPasteLink(input).ok).toBe(false);
  });

  it("does not treat a SoundCloud share code as an artist", () => {
    expect(ownerFromTrackUrl("soundcloud", "https://on.soundcloud.com/abc")).toBeUndefined();
    expect(ownerFromTrackUrl("soundcloud", "https://m.soundcloud.com/Demo/track")).toBe("demo");
  });
});
