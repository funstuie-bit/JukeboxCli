import { promises as fs } from "node:fs";
import { validEqualizer, validPlaybackSpeed, validReplayGain, type Equalizer, type ReplayGainMode } from "../player/audio-tools";
import { clampLyricLead } from "../player/lyrics";
import { validSponsorBlock, type SponsorBlockConfig } from "../player/sponsorblock";
import path from "node:path";
import { parseSpotifyInput } from "../sources/spotify/public";
import { normalizeSpotifyHandle } from "../sources/spotify/handle";
import { configFile, defaultLibraryDir } from "./paths";
import { resolveDefaultLibraryDir } from "./music-dir";
import { SPECTRUM_MODES, type SpectrumMode } from "../player/spectrum";
import { withDetectedLinuxKeyring } from "./cookies";
import { isPresetPack, type PresetPack } from "../player/linux-preset-packs";
import { PLAYER_THEMES, type PlayerTheme } from "../ui/theme";
import type { YtDlpChannel } from "../bin/ytdlp-fetch";
import type { YtDlpProvider } from "../bin/ytdlp-policy";
import { validAppearance, type Appearance } from "../ui/appearance";
import { sanitizeBindings, type Bindings } from "../ui/shortcuts";
import { logEvent } from "../diagnostics/log";

let pendingConfigNotice = "";
/** Read and clear any non-fatal warning captured while loading config.json. */
export function consumeConfigNotice(): string {
  const notice = pendingConfigNotice;
  pendingConfigNotice = "";
  return notice;
}

export type ServerBrowseTab = "recent" | "by-artist" | "artists" | "playlists";
export const SERVER_BROWSE_TABS: readonly ServerBrowseTab[] = ["recent", "by-artist", "artists", "playlists"];

export interface Config {
  /** Remembered default browse view for Music Servers (Navidrome/Subsonic/Jellyfin). */
  serverBrowseTab?: ServerBrowseTab;
  equalizer?: Equalizer;
  replayGain?: ReplayGainMode;
  loudnessNorm?: boolean;
  playbackSpeed?: number;
  sleepFade?: boolean;
  /** Prefer creator's original YouTube audio over AI auto-dubbed tracks (default true). */
  preferOriginalAudio?: boolean;
  /** Optional ISO language code to prefer for audio tracks (e.g. "en", "es"). */
  preferredAudioLang?: string;
  /** Opt-in SponsorBlock auto-skip for non-live YouTube items (off by default). */
  sponsorBlock?: SponsorBlockConfig;
  /** Opt-in desktop track-change notifications (off by default). */
  desktopNotifications?: boolean;
  lowPower?: boolean;
  lifecycle?: boolean;
  downloadEstimates?: boolean;
  keybindings?: Bindings;
  browseArtwork?: boolean;
  playerLayout?: "classic" | "clean";
  appearance?: Appearance;
  queueContinuation?: boolean;
  /** Opt-in Autoplay of similar YouTube Music tracks when a queue finishes (off by default). */
  autoplaySimilar?: boolean;
  artworkColours?: boolean;
  vimNavigation?: boolean;
  mouseMode?: "off" | "wheel" | "click";
  /** Dismissible Home setup checklist; settings remain available afterwards. */
  homeSetupDismissed?: boolean;
  autoLoadMore?: boolean;
  /** Optional Linux fullscreen preset collection; extra packs download only on request. */
  fullscreenPresetPack?: PresetPack;
  fullscreenAudio?: "player" | "system";
  /** Explicit opt-in to LRCLIB metadata queries while the lyrics panel is open. */
  lyricsOnline?: boolean;
  /** Optional lyrics lookahead lead time in seconds (0..1.0). */
  lyricsLeadSec?: number;
  /** Player/queue and navigation chrome palette. */
  playerTheme?: PlayerTheme;
  /** Disable decorative fallback animation (default true). */
  reducedMotion?: boolean;
  /** Live spectrum presentation; analysis remains separately opt-in. */
  visualizerMode?: SpectrumMode;
  /** Where downloaded audio files live. */
  libraryDir: string;
  /** The user's YouTube handle (public playlists). */
  youtubeHandle?: string;
  /** The user's SoundCloud handle (public likes + sets). */
  soundcloudHandle?: string;
  /** The user's Spotify username (public playlists on their profile). */
  spotifyHandle?: string;
  /** @deprecated Migrated to spotifyHandle when it was a user id. */
  spotifyProfile?: string;
  /** Whether the first-run wizard has completed. */
  firstRunComplete: boolean;
  /** Check for yt-dlp updates at every launch (staged, applied when idle). */
  ytdlpAutoUpdate?: boolean;
  /** Managed yt-dlp release channel. Nightly is upstream's regular-user recommendation. */
  ytdlpChannel?: YtDlpChannel;
  /** Overrides only yt-dlp ownership; absent retains the install's default. */
  ytdlpProvider?: YtDlpProvider;
  /** Path to a cookies.txt file for yt-dlp (Netscape format). Bypasses rate limits. */
  cookiesFile?: string;
  /** Browser profile for yt-dlp --cookies-from-browser (e.g. "chrome:Default"). Takes precedence over cookiesFile. */
  cookiesFromBrowser?: string;
  /** Audio format for downloads: "best" (default), "mp3", "flac", "wav", "m4a", "opus", "vorbis". */
  audioFormat?: string;
  /** Audio quality: 0 (best) to 10 (worst). Default 0. Only affects re-encoding. */
  audioQuality?: string;
  /** yt-dlp format string override (e.g. "bestaudio", "ba", "bestaudio[ext=m4a]"). */
  formatString?: string;
  /** Whether to re-encode to the target format even if best-available matches. */
  reencodeAudio?: boolean;
  /** Minimum sleep between downloads (seconds). Default 1. */
  sleepInterval?: number;
  /** Maximum sleep between downloads (seconds). Default 3. */
  maxSleepInterval?: number;
  /** Number of retries on failure. Default 5. */
  retries?: number;
  /** Embed subtitles if available. Default false. */
  embedSubs?: boolean;
  /** Embed chapters if available. Default false. */
  embedChapters?: boolean;
  /** Custom output template override (yt-dlp -o format string). If set, replaces the default. */
  outputTemplate?: string;
}

/** Drop deprecated keys before returning config or writing it to disk. */
export function stripDeprecatedConfig(config: Config): Config {
  const { spotifyProfile: _, ...rest } = config;
  return rest;
}

export const defaultConfig: Config = {
  keybindings: {},
  browseArtwork: false,
  playerLayout: "classic",
  appearance: validAppearance({}),
  queueContinuation: false,
  artworkColours: false,
  vimNavigation: false,
  mouseMode: "wheel",
  autoLoadMore: false,
  lyricsOnline: false,
  playerTheme: "lavender",
  reducedMotion: true,
  visualizerMode: "classic",
  libraryDir: defaultLibraryDir,
  firstRunComplete: false,
  ytdlpAutoUpdate: true,
  ytdlpChannel: "nightly",
  audioFormat: "best",
  audioQuality: "0",
  reencodeAudio: false,
  sleepInterval: 1,
  maxSleepInterval: 3,
  retries: 5,
  embedSubs: false,
  embedChapters: false,
};

export async function loadConfig(): Promise<Config> {
  let raw: string;
  try {
    raw = await fs.readFile(configFile, "utf8");
  } catch {
    // True first run (no config yet): ask the OS where Music really lives.
    // Once a config file exists this never runs again, so the registry is
    // queried at most once per machine.
    return { ...defaultConfig, libraryDir: process.env.JUKEBOXCLI_HOME ? defaultLibraryDir : await resolveDefaultLibraryDir() };
  }
  try {
    const parsed = JSON.parse(raw) as Partial<Config>;
    const cfg = { ...defaultConfig, ...parsed };
    cfg.browseArtwork = parsed.browseArtwork === true;
    cfg.serverBrowseTab = SERVER_BROWSE_TABS.includes(parsed.serverBrowseTab as ServerBrowseTab) ? parsed.serverBrowseTab as ServerBrowseTab : "recent";
    cfg.equalizer = validEqualizer(parsed.equalizer);
    cfg.replayGain = validReplayGain(parsed.replayGain);
    cfg.loudnessNorm = parsed.loudnessNorm === true;
    cfg.playbackSpeed = validPlaybackSpeed(parsed.playbackSpeed);
    cfg.sleepFade = parsed.sleepFade !== false;
    cfg.preferOriginalAudio = parsed.preferOriginalAudio !== false;
    cfg.preferredAudioLang = typeof parsed.preferredAudioLang === "string" && /^[a-z]{2,3}(?:-[a-zA-Z0-9]{2,4})?$/.test(parsed.preferredAudioLang.trim())
      ? parsed.preferredAudioLang.trim() : undefined;
    cfg.sponsorBlock = validSponsorBlock(parsed.sponsorBlock);
    cfg.desktopNotifications = parsed.desktopNotifications === true;
    cfg.lowPower = parsed.lowPower === true;
    cfg.lifecycle = parsed.lifecycle !== false;
    cfg.downloadEstimates = parsed.downloadEstimates === true;
    cfg.playerLayout = parsed.playerLayout === "clean" ? "clean" : "classic";
    cfg.appearance = validAppearance(parsed.appearance);
    cfg.queueContinuation = parsed.queueContinuation === true;
    cfg.autoplaySimilar = parsed.autoplaySimilar === true;
    const sanitized = sanitizeBindings(parsed.keybindings);
    cfg.keybindings = sanitized.bindings;
    if (sanitized.dropped.length) {
      const summary = sanitized.dropped.map(d => `${d.label} (${d.key})`).join(", ");
      pendingConfigNotice = `Reset conflicting shortcut${sanitized.dropped.length === 1 ? "" : "s"}: ${summary}`;
      void logEvent("app", pendingConfigNotice);
    }
    cfg.artworkColours = parsed.artworkColours === true;
    cfg.vimNavigation = parsed.vimNavigation === true;
    cfg.mouseMode = parsed.mouseMode === "off" || parsed.mouseMode === "click" ? parsed.mouseMode : "wheel";
    cfg.homeSetupDismissed = parsed.homeSetupDismissed === true;
    cfg.autoLoadMore = parsed.autoLoadMore === true;
    cfg.fullscreenAudio = parsed.fullscreenAudio === "system" ? "system" : "player";
    cfg.fullscreenPresetPack = isPresetPack(parsed.fullscreenPresetPack) ? parsed.fullscreenPresetPack : "classic";
    cfg.lyricsOnline = parsed.lyricsOnline === true;
    cfg.lyricsLeadSec = clampLyricLead(parsed.lyricsLeadSec);
    cfg.playerTheme = PLAYER_THEMES.includes(parsed.playerTheme as PlayerTheme) ? parsed.playerTheme as PlayerTheme : "lavender";
    cfg.reducedMotion = typeof parsed.reducedMotion === "boolean" ? parsed.reducedMotion : true;
    cfg.visualizerMode = SPECTRUM_MODES.includes(parsed.visualizerMode as SpectrumMode)
      ? parsed.visualizerMode as SpectrumMode : "classic";
    cfg.cookiesFromBrowser = withDetectedLinuxKeyring(cfg.cookiesFromBrowser);
    cfg.ytdlpChannel = parsed.ytdlpChannel === "stable" ? "stable" : "nightly";
    cfg.ytdlpProvider = parsed.ytdlpProvider === "managed" || parsed.ytdlpProvider === "system" ? parsed.ytdlpProvider : undefined;
    if (!cfg.spotifyHandle && parsed.spotifyProfile) {
      const ref = parseSpotifyInput(parsed.spotifyProfile);
      if (ref.type === "user") {
        cfg.spotifyHandle = normalizeSpotifyHandle(parsed.spotifyProfile);
      }
    }
    return stripDeprecatedConfig(cfg);
  } catch {
    return { ...defaultConfig };
  }
}

export async function saveConfig(config: Config): Promise<void> {
  await fs.mkdir(path.dirname(configFile), { recursive: true });
  await fs.writeFile(
    configFile,
    JSON.stringify(stripDeprecatedConfig(config), null, 2),
    "utf8",
  );
  // Pre-create the music folder so downloads and "open folder" always land
  // somewhere real; a bad path must never break a config save.
  await fs.mkdir(config.libraryDir, { recursive: true }).catch(() => {});
}
