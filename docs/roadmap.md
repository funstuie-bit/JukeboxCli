# Roadmap

## Pre-release 2.0.0-beta.2 — post-1.9.0 upgrades (Stages 1–6)

Published as GitHub pre-release **`v2.0.0-beta.2`** (following `v2.0.0-beta.1`, adding
the 64 MiB `yt-dlp` metadata buffer fix, redacted stream-lookup diagnostic logging,
arched compact/laptop ASCII jukebox cabinet, and visible version in Settings; published
stable Latest / Homebrew remains **1.9.0**). Independent TypeScript/mpv implementations inspired by
Phaenna, pova, SoulWave, Musinator and Cloofy; no upstream source or assets copied.

- [x] **Stage 1 — Audio & sleep polish:** ReplayGain (`off`/`track`/`album`), separate
  bypass-default `@jukebox-norm` loudness filter, `0.5×`–`2.0×` pitch-locked playback
  speed (live-radio safe), and 10-second sleep-timer volume fade-out with restoration.
- [x] **Stage 2 — Lyrics & expanded themes:** per-song sync offsets (`[`/`]`/`{`/`}`/`\`),
  full-screen lyrics mode (`e`), explicit local `.lrc` saving (`s`), plus Catppuccin
  Mocha, Tokyo Night, Rosé Pine, Gruvbox Dark, Nord and Dracula palettes with WCAG
  contrast checks.
- [x] **Stage 3 — Video & SponsorBlock:** prefer original creator audio over AI dubs,
  live `mpv` audio/subtitle track picker, Picture-in-Picture (`ontop`), and opt-in
  read-only SponsorBlock auto-skip with category toggles and undo.
- [x] **Stage 4 — Discovery & saved lists:** signed-out YouTube Music Quick Picks &
  Moods (`M`), Song Radio and opt-in end-of-queue Autoplay, debounced search
  suggestions, local Watch Later (`w`) and Save Queue as Playlist (`S`).
- [x] **Stage 5 — Podcasts & Music Servers:** Podcasts (`K`, Apple Podcasts + RSS/Atom
  feeds reusing resume/speed) and read-only Navidrome/Jellyfin/Subsonic servers (`J`)
  with mode-`0600` token storage and credential-free session/history metadata.
- [x] **Stage 6 — Desktop hooks:** profile-scoped remote-control CLI (`--ctl`, `--bar`,
  `--play`), opt-in debounced desktop notifications, scoped Linux MPRIS2 bridge and
  **Match Omarchy** live theme support.
- [ ] Physical acceptance on macOS and Linux: live SponsorBlock/PiP, homelab
  Navidrome/Jellyfin streaming, desktop notifications, MPRIS/`playerctl`, Omarchy
  theme/bar integration, and Mac/Linux release CI before publication.

## Shipped in 1.9.0 — player polish and discovery

Plan approved for all six stages; implementation started 12 November 2026.
The core items below are in **1.9.0**. Keep one Mac/Linux codebase, the existing mpv player
and editable mixed-source queue. [Controls and limits](listening-tools.md).
Unchecked items are acceptance work or explicitly deferred extensions, not
features silently claimed complete.

### What we already have

- TubeTUI-inspired audio/video actions, dedicated video search, landscape
  previews, context menus and saved searches shipped in 1.6.x.
- Clean/classic player layouts, artwork accents, custom shortcuts and a theme
  editor with an isolated preview and explicit save/discard already exist.
- Timed/word-timed lyrics, live analysis, station discovery, paused session
  restoration and preloading already exist. Improve these rather than present
  them as entirely new features. Session resume is not per-video watch progress.

### 0. Establish the acceptance baseline

- [x] Recheck local audio, public anonymous YouTube audio/video, live radio,
  mode switching and queue preservation with isolated profiles and owned muted
  players. Separate the outstanding Mac seek-timing smoke assertion from an
  actual playback defect before changing playback behaviour.
- [x] Capture current small/medium/large layouts and idle/playing resource use.
  Do not require browser cookies for public playback or silently switch a saved
  cookie preference. Source restrictions remain external limits.

Acceptance so far: 986 tests passed / 6 skipped, typecheck, build/import and
production redraw guard; isolated source install/relocation/reinstall; owned
muted local/EQ/spectrum/timer, ICY radio, and anonymous YouTube video/audio/video.
The earlier online seek assertion did not reproduce. Built CLI checked in an
isolated TTY; native helper starts/exits with it. Resource samples are short
observations, not a multi-hour performance or physical-device guarantee.

### 1. Small-window identity and mini-player — first milestone

Inspired by Musinator's mini mode, addressing the MacBook Air's missing cabinet.

- [x] Add a smaller cabinet for ordinary laptop Home sizes rather than hiding
  the full-size mark at the current large-window threshold. At extremely small
  sizes use a small identity badge; playback controls take priority over art.
- [x] Add an explicit three-line mini-player: title/artist, progress or LIVE,
  transport/volume and a visible route back. Automatically use a compact layout
  when space genuinely runs out, without permanently changing the saved choice.
- [x] Let the navigation collapse where useful; preserve selection and scroll
  position on resize. Keep Home actions available without hidden focus targets.
- [x] Test 80×24, 100×30, 120×40 and 160×50 terminal cells, long titles, Unicode
  and ASCII fallbacks, zoom/resize, keyboard-only use and mouse opt-in modes.

### 2. Visual polish and full-interface theme previews

Inspired by Musinator's theme previews and Cloofy's cover-led shelves.

- [x] Refine the existing Clean player: balanced cover/metadata/lyrics/Up Next
  proportions, clearer focus, quieter borders and consistent spacing. Keep the
  classic layout available and preserve the queue while changing layout.
- [x] Turn Home's existing recents/stations into responsive cover shelves and
  quick-play tiles. Use the user's real local history, playlists and favourites;
  do not invent personalised recommendations or add account requirements.
- [x] Extend the existing theme draft to a full-interface palette preview
  covering Home, lists, menus and player. Save applies; Escape/cancel/unmount
  restores the previous appearance without config writes. Honour custom accents.
- [x] Add contrast checks for built-in solid palettes. Transparent backgrounds
  depend on terminal colours; offer a legible/high-contrast fallback rather than
  claiming a universal contrast guarantee. Respect reduced motion.
- [x] Load/render only visible artwork; no speculative off-screen prefetch;
  reuse the native/block fallbacks, overlay suppression and bounded caches.

### 3. Listening tools — audio details, sleep timer and equaliser

Inspired by Musinator; use the existing mpv IPC rather than its PipeWire engine.

- [x] Expose verified codec, bitrate when reported, channels, decoded
  sample rate and mpv audio-output format. Distinguish source from output;
  unknown stays unknown. No invented bit depth, bit-perfect or gapless badges.
- [x] Add a sleep timer: preset/custom minutes, end of track, and end of album
  where album boundaries are known. Show remaining time and Cancel. On expiry
  pause/disconnect live radio and suppress queue/repeat auto-advance; retain the
  queue. Never resume automatically after a timer fires or app restart.
- [x] Add a bypass-by-default 10-band EQ with Flat and a few presets, custom
  gains, Reset and explicit Save. Use headroom for boosts and explain that this
  is not a guarantee against every form of clipping.
- [x] Give EQ and analysis separate owned filter stages; do not overwrite the
  current spectrum graph, its pipes or lifetime guard. Verify coexistence with
  visualisers, local/YouTube/radio, audio/video switching and new queue entries.
- [x] Test timer races, pause/skip/repeat, live broadcasts, synthetic output events,
  unsupported filter builds and EQ bypass. No second audible player process.

### 4. Discoverable commands and complete pointer controls

Inspired by Cloofy's action palette and mouse interactions.

- [x] Add a searchable command palette backed by the existing action/shortcut
  registry: commands, settings, sections and relevant queue actions with current
  bindings and availability. Suggest Ctrl+K outside text entry, subject to
  conflict checks; preserve text-field editing chords and existing shortcuts.
- [x] Expand mouse decoding to press/motion/release and add drag-to-seek and
  volume with bounded command frequency. Never seek a LIVE/non-seekable source.
- [x] Use consistent hit areas and hover/focus feedback, keyboard alternatives,
  Shift-select text, menu dismissal and state restoration. Honour off/wheel/click
  preferences; no silent change of an existing user's mouse setting.
- [x] Surface the current mouse mode and relevant setup choices without hiding
  them in nested settings. Ensure a small-window palette/menu remains usable.

### 5. Richer discovery and per-item resume — discovery milestone

Finish the useful TubeTUI-inspired gaps, keeping music-first navigation.

- [x] Add responsive video result columns for available channel/date/views/
  duration and LIVE/queued/watched status, with a compact fallback. Preserve
  selection while loading or returning from playback.
- [x] Add per-media progress and explicit Resume / Start again actions, plus a
  Continue listening/watching Home shelf. Migrate history safely, keep a bounded
  record keyed by stable source IDs, provide Clear and never persist signed URLs.
  Do not seek live streams or auto-play on Home/startup. Test duplicate queue rows.
- [x] Add a chapter menu and previous/next chapter actions from actual media or
  extractor metadata. Display only valid chapter times on seekable items. Refresh
  expired media links without dropping queue order, pause, volume or resume state.
- [x] Offer an optional settled-selection download-size estimate with timeout,
  cancellation and cache. Label estimates/unknowns honestly and use the format
  the existing audio downloader will actually save, not a fictitious video size.
  No downloads or persistent files merely from highlighting a result.
- [ ] Consider local Watch later and subtitle/audio-language controls after the
  above; keep them distinct from modifying a YouTube account. Choose bindings
  through the existing shortcut registry, not by reusing occupied letters.

### 6. Laptop lifecycle and power awareness — platform milestone

Inspired by Cloofy's native platform adapters, not assumed portable Rust code.

- [x] Add scoped Mac/Linux adapters for sleep/wake and available output-route
  events. Pause/disconnect before sleep, remember position, refresh an expired
  stream on explicit resume and never wake into unexpected playback.
- [x] Add a documented low-power/reduced-motion policy for decorative animation,
  artwork prefetch and redraw frequency, without disabling essential controls.
- [x] Detect supported Mac headphone/output-disconnect events where feasible, with
  an honest unsupported fallback. A device change is not always a disconnect;
  don't claim universal AirPods support or silently change the output device.
- [x] No blanket disk access, TCC resets, permanent daemon or system audio config
  edits. Package any required helper explicitly and test its lifetime/cleanup.
- [ ] Physical acceptance on Apple Silicon/macOS and Linux: lid sleep/wake,
  headphone unplug/Bluetooth change, live-radio reconnect, quit and host exit.

### Scope, credits and release gates

- Preserve one owned mpv, mixed-source queue, cookies opt-in, private profile
  data and bounded resource use. No automatic external account writes.
- Defer Spotify Premium/DJ/Connect, account recommendations/subscriptions,
  Navidrome/Jellyfin/podcasts, scrobbling, crossfade, tag editing and automatic
  loudness scanning to separate proposals. They are not required for UI polish.
- Defer per-video tabs, CPU-rendered terminal video, X11 window overlays and
  voice translation. Keep the existing native Mac/Linux video window.
- Independent implementations, no upstream source/assets copied. TubeTUI is
  AGPL-3.0-only; this plan uses interaction ideas, not its code. Keep JukeboxCli's
  existing upstream notices and add accurate inspiration credits as work ships.
- Each milestone needs geometry/input tests, fake-clock/IPC tests where relevant,
  real muted player acceptance and no profile/cookie leakage. Re-run Mac/Linux
  source installs and Homebrew checks before a stable release; update README,
  feature status and release notes only for functionality actually delivered.
- All six stages were authorised together for1.9.0. Mac/Linux install CI gates
  stable publication. Physical lifecycle checks and broader long-session
  acceptance remain ongoing on the relevant hardware.

### Research references

Snapshots reviewed without installing or executing the third-party apps:

- [Musinator](https://github.com/smanookian/musinator/tree/d4f05a7eb7ed6e11c97a33f3e312eb02828c408c),
  0.1.5: mini mode, layout, theme previews, audio details, EQ and sleep timer.
- [TubeTUI](https://github.com/polblancoo/tubetui/tree/888e79cb7fa42469fc7ee8ba45b4cb5e51e5fd22),
  0.8.9: rich preview/results, progress/resume, chapters and settled estimates.
- [Cloofy](https://github.com/parda21/cloofy/tree/efb7e5fd31b564193ed5e40e4ebd72be4e1ac7ac):
  cover shelves, command palette, pointer controls and native lifecycle adapters.
- [mpv manual](https://mpv.io/manual/stable/): existing IPC audio/output properties,
  chapter/track lists and libavfilter support. Availability needs runtime checks.

## Shipped in 1.8.2

- [x] Make anonymous playback explicit rather than a missing setup field.
- [x] Separate source verification/rate limits/tool issues from cookie access.
- [x] Verify public cookie-free video/audio playback and no-profile regression.
- Source authentication/connection restrictions remain external limits, not a
  promise that every network or video will work anonymously.

## Shipped in 1.8.1

- [x] Publish accepted native Home thumbnails and adaptive Sixel colours.
- [x] Preserve fixed artwork widths and paint after Ink flushes loading frames.
- [x] Patch the development-only source-map-js dependency.
- [x] Real Foot/installed-app thumbnail acceptance and Mac/Linux install checks.
- [ ] Continue broader physical Mac and long-session memory/GPU acceptance.

## Implemented in source preview — 1.8.1-dev.3

- [x] Sharp native Home thumbnails alongside the featured cover; keep fallbacks.
- [x] Independent image lifetimes and foreground priority for overlapping views.
- [x] Adaptive Sixel colours and painting after Ink flushes loading frames.
- [x] Real Foot Home acceptance with long titles and hide/restore captures.

## Implemented in source preview — 1.8.1-dev.2

- [x] Prevent long Home titles from shrinking artwork and wrapping it over nearby UI.
- [x] Check thumbnail row geometry as well as simultaneous image visibility.

## Implemented in source preview — 1.8.1-dev.1

- [x] Keep Home's recent/station artwork visible together with the native featured cover.
- [x] Patch the development-only source-map-js dependency identified in the Linux audit.
- Stable/Homebrew remain 1.8.0; this preview is available from source on Mac/Linux.

## Shipped in 1.8.0

- [x] First-run/Home setup choices: mouse, colours, motion and direct extras links.
- [x] Dismissible Home checklist without automatic preference changes/downloads.
- [x] Recent artwork/station tiles, roomy cover header and opt-in artwork accents.
- [x] Reduced-motion-aware decorative cabinet lights; retain compact layouts.
- [x] Mac projectM status, progress and explicit install failure/retry feedback.
- [ ] Continue fresh-Mac projectM install/build and remote-display acceptance.

## Shipped in 1.7.0

- [x] Home dashboard with quick-launch cards, listening context, recents and stations.
- [x] Compact row/column budgets, stable selection and mouse/keyboard actions.
- [x] Explicit one-item Retry without cookies, with no saved-setting changes.
- [x] Separate anonymous/configured caches and non-persisted retry consent.
- [x] Isolated, geometry-correct Home documentation preview and regression coverage.

## Shipped in 1.6.2

- [x] Retain HLS audio selections with unknown codec and repair missing external audio.
- [x] Try an HLS soundtrack on the existing single YouTube playback retry.
- [x] Broaden Firefox detection, provide browser/manual fallbacks and explain access errors.
- [x] Clear stream caches when cookie selection changes and distinguish cookie-read failures.
- [x] Explain opt-in click controls and verify actual decoded audio in the player smoke check.

## Shipped in 1.6.1

- [x] Play separate YouTube picture/sound streams in the existing mpv process.
- [x] Preserve useful, safe video failure reasons instead of a blanket try-audio message.
- [x] Add regression coverage for expiry, audio reversion and private URL handling.
- Real Mac/Linux acceptance command: `npx tsx scripts/smoke-video.ts`, with an
  optional public YouTube URL. Available from source and the Mac Homebrew tap.

## Shipped in 1.6.0

- [x] Dedicated YouTube Videos, audio/video item menus and compact landscape previews.
- [x] Persistent search history, shared context menus and wider click navigation.
- [x] Reordered, renumbered and brighter sidebar, with Settings last.
- [x] Linux preset imports/extra packs and mpv-only fullscreen capture.
- [x] Production runtime timing-retention fix and bounded memory diagnostics.
- [ ] Continue multi-hour memory/GPU, broader terminal and physical Mac acceptance.
- Fuller results tables, drag seeking and timed live recording remain later work.

The preview entries below record development history for this stable release;
intermediate icon/numbering choices were superseded by the final implementation.

## Implemented in source preview — 1.6.0-dev.17

- [x] Compact video preview card sized to its content, with two-line titles.
- [x] Full landscape thumbnail framing in block/Sixel and native image modes.

## Implemented in source preview — 1.6.0-dev.16

- [x] Persistent independent search history and bounded cached results after restart.
- [x] Recent-search menus with repeat/clear actions and keyboard/mouse access.
- [x] Responsive YouTube thumbnail/details preview pane with selection following.
- [ ] Continue multi-hour memory/GPU and physical Mac acceptance after release.
- Fuller video tables, drag seeking and timed live recording remain later work.

## Implemented in source preview — 1.6.0-dev.15

- [x] Restore the user-preferred clapperboard after physical terminal feedback on the red icon.

## Implemented in source preview — 1.6.0-dev.14

- [x] Red play icon for the YouTube Videos sidebar entry.

## Implemented in source preview — 1.6.0-dev.13

- [x] Clearer coloured sidebar icons, brighter text and fixed icon/marker columns.
- [x] Shared sidebar width budgeting and aligned ASCII fallback.

## Implemented in source preview — 1.6.0-dev.12

- [x] Renumber sections in sidebar order: 5 Player, 6 Queue, 7 Music, 8 Radio, 9 Settings.
- [x] Shared navigation mapping for labels and key handling; current help/guides updated.

## Implemented in source preview — 1.6.0-dev.11

- [x] Settings at the end of the sidebar; icons across all sections, with plain-terminal fallbacks.
- [x] Stable keyboard shortcuts independent of the visual menu order.

## Implemented in source preview — 1.6.0-dev.10

- [x] Audio/video item choices beyond discovery: Home, saved lists, Queue, radio/URL and player search.
- [x] Original YouTube video playback for downloaded audio, preserving local files and queue occurrences.
- [x] Audio-first left-click; explicit video remains available through the menu and YouTube Enter.
- Unknown URLs are not probed merely to build menus; unsupported sources keep Play.

## Implemented in source preview — 1.6.0-dev.9

- [x] Left-click activates Home, saved-list, discovery, radio and queue entries.
- [x] Context actions on Home recent items/stations, shared song/playlist lists,
  radio, player search and Queue; nested row actions take priority over the player.
- [x] Clickable Settings and nested option menus. Keyboard navigation retained.
- Drag operations and full pointer coverage of specialist editors remain future work.

## Implemented in source preview — 1.6.0-dev.8

- Block unbounded live-broadcast downloads with explicit play-only feedback.
- Owned download-group cleanup on cancellation, pause and host exit; resistant
  helper and abrupt-host-exit regression coverage. Timed live recording remains
  a separate future feature.

## Implemented in source preview — 1.6.0-dev.7

- Compact anchored context-menu overlays in Now Playing and both Discover sections.
- Player/results remain visible, without reflow or losing queue selection;
  click-away dismissal, edge clamping and keyboard access.

## Implemented in source preview — 1.6.0-dev.6

- Fix the search focus trap: sidebar clicks work while typing in click mode.
- Visible search cancel target and bounded text field; result history remains
  session-only in this preview; dev.16 adds cross-restart search history.

## Implemented in source preview — 1.6.0-dev.5

- Now Playing right-click / c actions for transport, volume, audio/video and
  fullscreen effects, with isolated menu input and keyboard fallback.
- Search result menus retained in both Music Discover and YouTube Videos.

## Implemented in source preview — 1.6.0-dev.4

- Separate YouTube Videos sidebar section (Y), first-visit search field and
  visible query; Enter plays video and a plays audio only.
- Independent music/video browsing snapshots while moving between sections.
- Video title/channel/duration columns and small music/video/live/queued icons,
  with a compact list on narrow terminals and plain-symbol fallbacks.
- Persistent preview pane was deferred here; implemented in dev.16.


## Implemented in source preview — 1.6.0-dev.3

- General YouTube Videos search alongside the existing YouTube Music catalogue.
- Discover Y / clickable source selectors, paginated video results with available
  channel/duration/live/date/view metadata and existing audio/video actions.
- Cancelled searches cannot replace results from a newly selected catalogue.

The persistent preview pane ships in dev.16; a fuller TubeTUI-style table remains future work.
This change adds the requested search catalogue, not full browsing parity.


## Implemented in source preview — 1.6.0-dev.2 (15 October 2026)

- [x] Explicit Play audio / Play video actions in Discover; audio stays the default.
- [x] Separate video window using the existing mpv process, with CLI transport controls.
- [x] Discover action menu via right click or keyboard: play audio/video, play next, queue, download and details.
- [x] Switch the current item between audio and video, retaining position, pause and volume where the source supports seeking. Live streams reconnect at the live edge.
- [x] Closing the video window stops the current item and leaves JukeboxCli open. Subsequent queue entries default to audio.
- [x] Test stream resolution, switching races, window closure and owned-process cleanup; install the preview and push both remotes.

Inspired by TubeTUI interaction patterns; independently implemented. See [controls and acceptance limits](video-playback.md). These changes are included in stable 1.6.0; physical Mac acceptance and wider online-source coverage remain ongoing.

## Implemented in source preview — 1.6.0-dev.1

- Linux ZIP/folder preset imports with preview and explicit installation.
- Optional MilkDrop Original and En D downloads alongside Cream of the Crop.
- Linux mpv-only fullscreen capture with explicit system-output alternative.
- Clickable player transport, timeline seeking and volume controls.
- Local per-minute memory trends in session diagnostics.

See [setup guide](visualiser-and-diagnostics.md). Included in stable 1.6.0; wider
hardware/multi-hour acceptance remains ongoing.

## Shipped in 1.5.0

- Browsing artwork previews for local songs, collections and downloaded playlists.
- Optional Clean player layout and editable Up Next view; 7 retains the full queue.
- Draft theme editor with explicit save/cancel, background/border/contrast/accent.
- Custom transport/player/queue shortcuts with conflict checks and dynamic help.
- Height-aware settings menus that keep selection after toggles and editor visits.
- Opt-in queue continuation for explicitly started online collections, bounded
  and cancelled on stop/context replacement. No playback on import or downloads.

Independent implementations inspired by Orpheus; no source/assets copied.
See [controls and limitations](player-polish.md). Included in Homebrew.

## Also included from 1.4.0

- Session diagnostics viewer and explicit sanitised report export.
- JSON/M3U playlist import preview and export; missing files skipped, no automatic
  downloads or playback, music-relative local references across machines.
- Library genre browsing/search/details; read-only genre-tag scan on request.
- Optional artwork colours, j/k navigation and mouse row selection.
- Optional near-end Discover pagination (not automatic playback-queue extension).

See [controls and limitations](library-and-diagnostics.md). These changes are
included in Homebrew. Direct-display/physical hardware checks below
still need hands-on acceptance; automated checks cannot establish those results.

## Previous releases

Version 1.3.1 adds five Studay FM radio presets, website feed discovery and
station artwork on Mac and Linux. In Radio / URL (`8`), press `S` to browse.

Version 1.3.0 adds artist/album browsing, multi-track queue actions and responsive
text details in the library. Version 1.4.0 adds genre metadata, portable playlist
import/export and a session-log viewer.

Version 1.2.0 adds Mac fullscreen MilkDrop, Linux preset packs and logo-free
startup on both platforms. It retains the 1.1.1 fix for orphaned mpv playback.

The current production line includes local and online playback, an editable
mixed queue, Radio Browser, lyrics, terminal artwork, six compact live
visualiser styles, app-managed yt-dlp channels, Linux browser-keyring support,
macOS media controls, source installers, a pinned Homebrew formula and optional
Mac and Linux fullscreen MilkDrop effects.

Version 1.1.0 adds a separate projectM graphics window on Linux. It captures the
active PipeWire/PulseAudio output monitor, starts a shuffled community preset in
real fullscreen and leaves playback and the compact terminal visualiser running.
The dependency is optional.

## Next — hands-on coverage

- Library improvements inspired by mpv-music: songs/artist/album
  browsing, multi-track queue actions and responsive text details. Test `B`,
  Enter/Escape, `x`/`X`, `A`/`P` and `i` on your own collections and terminals.
  Genre metadata, portable playlist import/export and diagnostics are now in the
  1.4 release; exercise their controls with your own collection.

- Version 1.2.0 adds an opt-in Mac projectM 4 companion with Cream of the Crop
  and MilkDrop textures. Build, preset rendering and process-lifetime checks
  pass; a user test over screen sharing reports it working, with some visual
  artefacts attributed to the remote connection. Direct-display and longer
  playback checks remain useful. See
  [the Mac visualiser guide](mac-visualizer.md).

- Check iTerm2 artwork repainting, physical media keys and Control Centre on
  macOS, plus a clean Intel Mac installation.
- Exercise more Linux terminals, browsers and keyrings. KWallet continues
  through yt-dlp's platform handling unless testing shows a specific gap.
- Track changes in YouTube extraction and the community Radio Browser service.

## Shipped in 1.1.0 — full-screen visualiser

The separate Linux visual-effects mode provides evolving psychedelic imagery,
waveform geometry, feedback trails, colour fields and preset transitions in the
spirit of Winamp AVS/MilkDrop. It is independent of the compact player's bars
and peaks.

The [projectM](https://github.com/projectM-visualizer/projectm) integration opens
its standalone PulseAudio frontend from Now Playing or Settings.
On the Arch/Hyprland test host it entered real 5120×2160 fullscreen, rendered
MilkDrop presets and captured the selected headphone output monitor without
changing the default microphone. Closing the window returned to the terminal,
and quitting JukeboxCLI cleaned up the companion process. The launcher skips
projectM's branded introduction and selects a shuffled community preset.
The earlier shortcut-based skip still showed the logo briefly. Version 1.2.0
replaces it with a private frontend that selects a valid preset before the first
render. A native readiness handshake replaces the fixed 1.8-second shortcut.
Arch installation builds the companion against system libprojectM 3.1.12/Qt 5;
source and licences are retained. Longer memory-soak testing remains open.

projectM is an open-source, MilkDrop-compatible OpenGL renderer whose core
accepts PCM and performs its own FFT and beat detection. Version 1.6.0 uses a per-mpv PulseAudio monitor, with system capture explicitly selectable.
No second media stream or audio rerouting is introduced.

The dependency remains optional: ordinary startup, playback and the terminal
visualiser work when the fullscreen engine is absent. Longer hands-on checks
still cover track/radio changes, pause, unrelated system audio, CPU/GPU use and
frame pacing. The Mac companion uses a process-specific
CoreAudio tap instead; see the Mac guide above.

## Optional Linux packs — shipped in 1.2.0

Implemented: Classic / Cream of the Crop / Combined selection, confirmed optional
downloads with textures, pinned archive verification, flattened collision-safe
preset paths, retained notices and missing-pack fallback. Arch installer handles
core native dependencies and basic projectM presets; optional browser support and
extra-pack flags keep larger downloads explicit. See [pack guide](linux-preset-packs.md).

Version 1.6.0 adds user archive imports and two more pack choices. Still open:
newer native renderers, broader collections and long-session memory/GPU soak.
No full-collection shader compatibility claim.

## Later

- Evaluate drag seeking and further mouse coverage after the new click controls.
- Exercise 1.5's queue continuation with long online playlists; 1.4's optional
  pagination only loads visible Discover results.
- Consider other platforms once installation and playback tests exist.

## Not planned

- Separate YouTube Music sign-in, account likes or personalised-radio sync.
  Existing browser cookies remain the playback/download authentication route.
- DRM bypass, arbitrary website script execution or universal station discovery.
- Automatic downloads just from playing or queueing a track.
- Rewriting the interface framework just to look like another player.

There is no universal gapless guarantee, DRM support, general Radio Garden
browsing or automatic signed-in Music API access. See
[feature status](../FEATURES.md) for the current contract and known limits.

Packaged startup uses React production mode to avoid retaining development render
timing records during long sessions. Linux and macOS share the same release;
long-duration memory acceptance remains open (see [Linux handover](linux-development-handover.md)).
