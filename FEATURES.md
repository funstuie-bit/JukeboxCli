# Feature status

These features are in the app now. That doesn't mean every station, terminal
or online service will cooperate. The limits are listed below.

## Current release — 2.0.4

- **Library & download lifecycle safety:** writer-locked staging ownership with
  directory/device/inode/size/mtime verification on resume and cleanup, unified
  abort handling across pause/shutdown/cancel/existing-track work, ordered locking
  and verified copies on library moves, linear two-phase exclusive migration with
  local-alias and symlink protection, replacement-safe reconcile/conversion/wipe,
  and backward-compatible queue upgrades.

## Also included from 2.0.3

- **Performance & responsiveness:** lazy UI bundle split (`dist/app.js` 9 KB for
  `--bar`/`--ctl`/`--version`), cached native system `yt-dlp` probe, async parallel
  saved-queue restore, isolated 20 Hz `SpectrumPanel` updates, skipped unused
  FFmpeg waveform decodes, cached wrapped lyrics, faster wide-text row formatting,
  atomic `.progress` checkpoints for queues ≥256 tracks, visited-tab caching with
  `R` refresh in Music Servers, reused directory listings + I/O-safe deferral in
  library rescans, and single-pass bulk download / playlist operations.

## Also included from 2.0.2

- **Music Servers (`J`) artist sorting & drill-down:** `albums by artist` view
  (`alphabeticalByArtist` on Navidrome/Subsonic, `AlbumArtist,SortName` on Jellyfin),
  remembered default browse view (`serverBrowseTab` saved on `[` / `]`), lifted
  200-artist limit, and **Artist → Albums → Tracks** drill-down preserving cursor
  position on `Esc`.

## Also included from 2.0.1

- **Neon Wurlitzer Home cabinet:** multi-colour animated Home jukebox mark tracking
  the active theme and artwork palette (chasing bubble tubes, spinning vinyl dome,
  Art-Deco speaker grille in full size, glowing EQ bars in compact size; symmetric
  plain-ASCII fallback via `JUKEBOXCLI_LOGO=ascii`; respects `reducedMotion`).
- **YouTube HTTP 403 HLS video fallback:** fresh video retry prefers HLS
  video+audio (`m3u8`) when direct HTTPS video streams return 403.

## Also included from 2.0.0

- **Audio & sleep polish:** native `mpv` ReplayGain (`off`/`track`/`album`), optional
  bypassed-by-default `@jukebox-norm` loudness stage independent of EQ/visualiser,
  playback speed (`0.5×`–`2.0×`) with pitch lock (1× guard on LIVE streams), and a
  10-second gentle sleep-timer fade-out that restores configured volume on pause.
- **Lyrics & themes:** per-song sync offsets (`[`/`]` ±0.1s, `{`/`}` ±0.5s, `\` reset),
  full-screen lyrics mode (`e`), explicit local `.lrc` saving (`s`, local files only),
  and seven additional contrast-tested palettes (Catppuccin Mocha, Tokyo Night,
  Rosé Pine, Gruvbox Dark, Nord, Dracula, and Match Omarchy).
- **YouTube & video finish:** prefer original creator audio over AI auto-dubs, live
  `mpv` audio/subtitle track switching and Picture-in-Picture (`ontop`), opt-in
  SponsorBlock auto-skip with undo, signed-out YouTube Music Quick Picks & Moods (`M`),
  Song Radio and opt-in end-of-queue Autoplay, live search suggestions on their own
  non-overlapping row, local Watch Later (`w`), Save Queue as Playlist (`S`), 64 MiB
  `yt-dlp` JSON buffer for large YouTube videos, and redacted lookup-error logging into
  `9 Settings → Session diagnostics` (`E` exports a sanitised report).
- **Podcasts & remote libraries:** Podcasts (`K`) via Apple Podcasts directory and
  RSS/Atom feeds reusing per-item resume, chapters and playback speed; read-only
  Navidrome, Jellyfin and Subsonic servers (`J`) with mode-`0600` token storage and
  in-memory stream resolution (zero credentials in session/history JSON).
- **Desktop hooks, Linux MPRIS2 & UX polish:** profile-scoped remote-control CLI
  (`--ctl`, `--bar`, `--play`), opt-in debounced desktop track notifications, a
  zero-dependency pure-Node Linux session D-Bus MPRIS2 service owning
  `org.mpris.MediaPlayer2.jukeboxcli` (clean exit, no daemon), Linux keyring
  cookie-error classification (`Retry without cookies`), `Clear cookies` pinned first
  in `Settings → Cookies`, `Select` scroll hints, visible version in `9 Settings`,
  and an arched compact ASCII jukebox with a 32-row full-cabinet threshold.

## Also included from 1.9.0

- Compact Home cabinet, three-line mini-player, collapsible sidebar and a more
  balanced Clean layout. Responsive real-history/Continue and station covers.
- Full-interface palette previews with Save/discard; solid-theme contrast checks.
- Verified mpv audio details, minute/track/album sleep timers and a saved 10-band
  EQ with an independently owned filter. Flat/bypass keeps spectrum analysis.
- Searchable command palette, chapter actions, pointer hover, seek/volume drag.
- Bounded per-media resume history, Resume/Start again, richer wide video rows
  and opt-in, cancellable audio download-size estimates.
- Scoped Mac sleep/output/low-power helper and Linux logind sleep observer.
  No wake auto-play. Manual low-power visuals; unsupported events are labelled.

See [controls, behaviour and platform limits](docs/listening-tools.md).
Mac/Linux installation checks gate publication. Physical sleep/headphone and
Bluetooth acceptance remains device-specific; no universal detection claim.

## Also included from 1.8.2

- Explicit Anonymous / cookies optional mode when no browser/file is selected.
- Distinct safe playback and pasted-YouTube errors for source verification,
  throttling, restricted content, tool failures and real cookie-read failures.
- Cookies remain opt-in. No automatic browser selection, authentication
  downgrade, repeated bot-challenge retries or guarantee against source blocking.

## Also included from 1.8.1

- Native Home thumbnails and the featured cover render together in supported
  terminals; block/simple artwork remains available as a fallback. Adaptive
  Sixel colours preserve photographic detail, with painting after text flushes.
- Artwork keeps its decoded width beside long titles, preventing wrapped pixel
  rows from overlapping panel headings or neighbouring items.
- Patched development-only source-map-js dependency. Available from source on
  Mac/Linux and through the Mac Homebrew tap.

## Also included from 1.8.0

- Home u Setup & extras: opt-in mouse controls, artwork colours, motion, direct
  settings and optional projectM confirmation. Dismissible persistent checklist.
- Cover-led Home tiles/header in roomy windows; static/simple fallbacks and
  compact layouts elsewhere. Shared artwork accents honour custom appearance.
- Slow decorative grille lights while playing, only with reduced motion off;
  no timer while paused/loading/hidden/unmounted.
- Mac projectM installed-state hint, progress steps and explicit failure/retry.
  No automatic downloads or preference changes.

## Also included from 1.7.0

- Responsive Home cards for music/videos/radio/library/queue/download, listening
  context and counts, grouped recents/stations and compact small-window choices.
- Explicit Retry without cookies after cookie-read failures, from the error bar,
  player c menu or Home. No silent fallback or saved preference changes; one item
  only, including its mode switches, with separate anonymous/configured caches.
- Offline, isolated dashboard previews; Home never starts playback or downloads.

## Also included from 1.6.2

- Retain codec-unidentified HLS soundtracks and attach missing external audio
  after video playlist loads. The single retry can choose HLS audio for YouTube.
- Broader Firefox profile detection, automatic browser/manual profile choices,
  visible access errors and stream-cache invalidation when cookies change.
- Settings shows the active mouse mode; clicks remain an explicit opt-in.

## Also included from 1.6.1

- Separate YouTube video/audio streams play in the same mpv process; combined
  streams and silent videos remain supported. Mode switches retain the queue.
- Safe, specific errors explain unsupported formats, cookies and lookup timeouts.
- Stream URLs stay in memory; either stream's expiry invalidates the cached pair.

Available from source on Mac/Linux and the Mac Homebrew tap.

## Also included from 1.6.0

- Independent persistent search history for Music Discover and YouTube Videos;
  30 recent searches and up to 100 cached results each. Reopen/clear with h or a click.
  Results restore locally; thumbnails load separately. A new search refreshes pagination.
- Compact YouTube thumbnail/details card with a content-sized border, full-image
  landscape framing, two-line titles, selection following and i toggle;
  compact list on smaller terminals and settled artwork loading.
- Coloured clapperboard for YouTube Videos.
- Coloured icons in fixed-width sidebar columns and brighter labels; Settings appears last, with number shortcuts following the displayed order.
- Item menus offer audio/video for YouTube and recognised video files/URLs.
  Downloaded YouTube audio can stream its original video without changing the saved file.
- Single-click play/open across listening lists; right-click item actions on Home,
  Library, History, playlists, radio, player search and Queue, as well as Discover/Now Playing.
- Clickable Settings rows and nested choices; keyboard navigation remains available.

- Live broadcasts are play-only, with backend download filtering and explicit queue status.
- Owned download process groups are cleaned up on cancellation and app/terminal exit.

- Sidebar navigation stays clickable during text entry; search has a clickable cancel hint.

- Compact right-click pop-ups over results and Now Playing; click outside or Esc closes.
- Now Playing right-click / c menu: transport, volume, audio/video and fullscreen effects.

- Separate YouTube Videos section (Y), direct Enter video / a audio playback,
  remembered browsing state, result columns and small icons. Music Discover is 7.

- Discover keyboard/right-click audio/video actions and per-item video window.
- Player W switches audio/video; window closure stops the item, retaining the queue.
- See [video controls and limits](docs/video-playback.md).

- Linux preset ZIP/folder preview/import, plus optional MilkDrop Original and En D.
- Linux fullscreen defaults to mpv-only audio capture; explicit system mix option.
- Click-mode player transport/seek/volume controls and local memory trend logging.
- Packaged startup loads production React to prevent development timing retention.

See [setup and limits](docs/visualiser-and-diagnostics.md).

## Supported

Version 1.5.0 includes the optional [player polish features](docs/player-polish.md):
browsing artwork, Clean/Up Next, theme and shortcut editors, and online playlist
queue continuation. Available on Mac and Linux, including Homebrew.

It also retains the
[1.4 additions](docs/library-and-diagnostics.md): diagnostics/report export,
portable playlist files, genre scanning/browsing and optional interface controls.
Available on Mac and Linux, including the Homebrew release.

- Home with recent local/online plays and saved stations. No library required.
- Local library, playlists, downloads, conversion and custom output folders.
- Artist/album/genre browsing (`B`), multi-track queue
  selection (`x`, `X`, `A`, `P`) and responsive text details (`i`) in Library.
- Signed-out YouTube Music search for songs, videos, albums, artists and playlists.
- Local/online search inside Now Playing: `S`, then `l:`, `s:` or `v:`.
- Mixed local, online and live queue: append, play next, reorder, remove,
  shuffle/repeat and paused session restore. Queue removal never deletes music.
- YouTube/direct audio playback without importing or downloading.
- Browse Radio Browser through ten quick genre channels, popular stations,
  genre/tag, country or station-name search. Save, rename and remove favourites;
  find feeds from websites or PLS/M3U playlists, and refresh station artwork.
  Live pause disconnects; play reconnects.
- Five Studay FM presets in Radio / URL (`S`), with station artwork and website
  feed discovery. Play, queue or save individually; nothing starts automatically.
- Stream/radio listening history and replay from Home.
- Ghostty/Kitty-compatible, iTerm2 and Sixel artwork, including sharp stable
  covers in Foot; a text drawing in Apple's Terminal and blocks elsewhere.
- Lavender, Calm, Ember, Ocean and Forest player themes, plus optional
  decorative motion.
- Responsive player layouts, including a balanced 45/55 player/queue split,
  larger artwork and a taller spectrum in very wide terminals. Queue rows fill
  the panel so selection and time stay aligned with its right edge.
- Live eight-band visualiser for music and radio by default on Linux and macOS,
  with six persistent styles. A static local waveform is available.
- Optional Mac and Linux fullscreen projectM/MilkDrop effects, launched with
  uppercase `F` or from Player appearance; the terminal visualiser continues
  independently. The Mac opt-in installer includes Cream of the Crop presets
  and MilkDrop textures and skips the projectM logo screen.
- The Linux companion selects a real preset before rendering any
  frame, eliminating the brief branded intro. Private Qt 5 frontend build against
  system libprojectM 3.1.12; no compositor shortcut dependency.
- On Linux: Classic / Cream of the Crop / combined fullscreen collections,
  with extra presets and textures downloaded only on request. Arch source
  installer includes native dependencies and the basic pack by default, with
  opt-outs and optional browser-cookie dependencies.
- Local whole-track waveform; optional local/cached/online lyrics with supplied
  line/word timing, manual matching and a plain-text alternate provider.
- Browser/file cookies for playback and downloads, including detected GNOME
  Keyring decryption for Chromium-family browsers on Linux; no separate Music sign-in.
- Choose system or app-managed yt-dlp independently of mpv/ffmpeg, including on
  Homebrew. App nightly/stable updates are downloaded and startup-checked, then
  applied on restart. Doctor separates provider, requested channel, installed
  version, pending update and system tools.
- macOS media controls through mpv, independent source install and a pinned
  Homebrew source formula.

The quick radio choices search Radio Browser for Lo-fi, Synthwave, Ambient,
Chillout, Jazz, Classical, House, Drum & Bass, Reggae or Rock. They do not copy
or proxy cliamp feeds.

## Experimental and limited

- Mac fullscreen effects need macOS 14.4+, a local optional build and system
  audio-recording permission. They capture only JukeboxCli's mpv audio. Community
  presets vary in GPU cost and compatibility with Apple's OpenGL implementation.
- Linux 1.6.0 effects isolate mpv by default and offer system output explicitly. projectM remains optional.
- [Audio-reactive visualiser](docs/visualiser-prototype.md): accepted on Intel
  Linux; wider stream, terminal and CPU testing remains useful.
- YouTube discovery uses an unofficial API. Cookies do not supply account APIs.
- Next-track preparation is best effort, not guaranteed gapless playback.
- Radio entries are community-maintained, so availability and metadata vary.
  General Radio Garden browsing, DRM, authenticated feeds and JavaScript
  execution are unsupported.
- Other Linux browser keyrings still use yt-dlp's normal platform detection.
- Artwork and lyrics depend on available metadata and terminal/provider support.
- macOS media controls may appear under mpv's system identity.

## Planned

See the [roadmap](docs/roadmap.md) for release preparation and later ideas.
There's no promised date, and this isn't a complete port of another player.
