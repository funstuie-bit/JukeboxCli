# Changelog

Release notes describe what changed in each build. For what works now and the
remaining limits, see [feature status](FEATURES.md).

## 2.0.4 — Library & download lifecycle safety, staging ownership & reliability hardening

- **Download staging & queue lifecycle:** bind staged partial files to their
  transfer and verify directory, device, inode, size, and modification time under
  the writer lock before resuming or cleaning up; fall back to a fresh stage
  folder when verification fails; track split and reunited library moves across
  restarts; unify pause, shutdown, cancel, and existing-track abort handling; and
  preserve paused jobs when upgrading from older queue snapshots.
- **Library moves, migration, conversion & wipe:** lock sending and receiving
  staging folders in a consistent order during library moves, verify copies
  before removing sources, and re-verify destination identities before updating
  the index; use two-phase verified exclusive migration that scales linearly
  across large multi-folder libraries while protecting local aliases, symlinked
  paths, and concurrently replaced files; respect local aliases, pending moves,
  and observed replacements during reconcile, conversion, and explicit download
  wipe; and keep navigation locked while library file operations are active.
- **Reliability & installer fixes:** validate media server identities and surface
  failed credential or subscription writes, probe both media tools before
  adoption, honour the selected install prefix when reading npm packaging config,
  and expand regression coverage across macOS and Linux.

## 2.0.3 — Performance & responsiveness across startup, playback, large queues & servers

- **Startup & CLI (`#7`, `#10`, `#16`):** split `dist/application.js` lazily so
  `--version`, `--help`, `--bar`, and `--ctl` load only a 9.12 KB `dist/app.js`
  and detect incomplete socket replies; cache unchanged native system `yt-dlp`
  startup probes for 2 minutes; check saved local queue files asynchronously in
  bounded parallel batches during session restore.
- **Playback & UI CPU (`#3`, `#11`, `#12`, `#15`):** isolate 20 Hz spectrum
  updates inside `SpectrumPanel`, skip full-track FFmpeg waveform decodes when
  the live visualiser is active or compact layout hides the panel, reuse wrapped
  lyrics between playback position ticks, and speed up wide-text row formatting
  in Queue and Discover.
- **Large libraries, queues & servers (`#4`, `#5`, `#6`, `#8`, `#9`, `#13`, `#14`):**
  write atomic `.progress` checkpoints for queues ≥256 tracks instead of rewriting
  full session JSON every second, reuse Music Servers tabs during a visit with
  `R` refresh, reuse directory listings and defer cleanup on I/O errors during
  library rescans, check portable playlist files in bounded batches without unused
  local path indexing, and speed up playlist download duplicate checks, bulk
  pause/resume, and `Download all` matching.

## 2.0.2 — Music Servers artist sorting, saved default view & Artist → Albums drill-down

- **Music Servers (`J`) artist sorting & drill-down:** add an **`albums by artist`**
  browse view (`getAlbumList2?type=alphabeticalByArtist` on Navidrome/Subsonic,
  `SortBy=AlbumArtist,SortName` on Jellyfin), remember the last chosen server view
  (`recent` / `albums by artist` / `artists` / `playlists`) in `config.json`
  (`serverBrowseTab`), lift the 200-artist cap, and add **Artist → Albums → Tracks**
  drill-down with cursor preservation when stepping back with `Esc`.

## 2.0.1 — Neon Wurlitzer animated Home mark & YouTube 403 HLS video fallback

- **Neon Wurlitzer jukebox mark:** redesign the Home cabinet (`JukeboxMark`) with
  layered theme colours, rounded neon arch, chasing side bubble tubes, spinning
  vinyl dome, Art-Deco speaker grille (full 10-line mark), and glowing EQ speaker
  bars (6-line compact mark), retaining a symmetric plain-ASCII fallback for
  `JUKEBOXCLI_LOGO=ascii`.
- **YouTube HLS video fallback on HTTP 403:** include `bestvideo[protocol^=m3u8]`
  (plus `best[protocol^=m3u8]`) on the single fresh YouTube video retry so videos
  whose direct HTTPS video stream returns 403 (such as 4K AV1 `401`) automatically
  recover onto full-resolution HLS video + audio instead of failing in `mpv`.

## 2.0.0 — Audio/lyrics/themes, video & SponsorBlock, Podcasts, Music Servers & Linux MPRIS2

Promotes the `2.0.0-beta.1`–`beta.3` and Linux follow-up work to the shared macOS
and Linux stable release (and updates the macOS Homebrew formula pin).

- **Audio & sleep tools:** native `mpv` ReplayGain (`off`/`track`/`album`), separate
  `@jukebox-norm` loudness normalisation filter (bypassed by default), pitch-locked
  playback speed (`0.5×`–`2.0×`, live-safe), and 10s sleep-timer fade-out restoring
  configured volume on pause.
- **Lyrics & themes:** per-track synced lyrics offsets (`[`/`]`/`{`/`}`/`\`), full-screen
  lyrics view (`e` / Commands), explicit local `.lrc` sidecar saving (`s`), and seven
  new WCAG-verified palettes (Catppuccin Mocha, Tokyo Night, Rosé Pine, Gruvbox Dark,
  Nord, Dracula, and Match Omarchy).
- **YouTube, discovery & video:** prefer original creator audio over AI auto-dubs, live
  `mpv` audio/subtitle track switcher, Picture-in-Picture (`ontop`), opt-in SponsorBlock
  auto-skip with undo, signed-out YouTube Music Quick Picks & Moods (`M`), Song Radio
  and opt-in Autoplay, debounced search suggestions on their own non-overlapping row,
  local Watch Later (`w`), Save Queue as Playlist (`S`), 64 MiB `yt-dlp` JSON buffer for
  large metadata tables, and redacted stream-lookup failure logging in `9 Settings →
  Session diagnostics`.
- **Podcasts & Music Servers:** Podcasts (`K` — Apple Podcasts directory + RSS/Atom
  feeds reusing resume/chapters/speed) and read-only Navidrome/Jellyfin/Subsonic servers
  (`J` — mode-`0600` tokens, zero credentials in session/history JSON).
- **Desktop hooks & Linux MPRIS2:** profile-scoped remote-control CLI (`--ctl`, `--bar`,
  `--play`), opt-in debounced desktop track notifications, and a zero-dependency pure-Node
  Linux session D-Bus MPRIS2 service owning `org.mpris.MediaPlayer2.jukeboxcli` (or
  `.instance<pid>`) with clean release on exit.
- **UX, cookies & security:** arched compact ASCII jukebox + 32-row full-cabinet
  threshold, visible `JukeboxCli v2.0.0` version in `9 Settings`, Linux keyring
  cookie-error recovery (`Retry without cookies`), `Clear cookies` pinned first in
  `Settings → Cookies`, `↑/↓ N more` scroll indicators on `Select` lists, and zero
  `npm audit` vulnerabilities (`cross-spawn`, `vitest`, `vite` patched).
- Independent interaction inspiration from Phaenna, pova, SoulWave, Musinator and
  Cloofy; no upstream source or artwork copied.

### Beta & pre-release history (included in 2.0.0)

## 2.0.0-beta.3 — Pre-release (Discover search bar layout fix)

- **Search bar & suggestions layout:** account for the live suggestions row in the
  `YouTube Videos` and `Music Discover` height budget, fit suggestion chips cleanly
  on a single line, and lock header/search/status rows (`flexShrink={0}`) so typing
  never jumps onto the section header or collides with `Editing search`.

## 2.0.0-beta.2 — Pre-release (stream buffer fix, jukebox cabinet & Settings version)

- **Large YouTube metadata fix:** raise `yt-dlp --dump-single-json` `maxBuffer` from
  8 MiB to 64 MiB in stream resolution and size estimation so videos with large caption
  and format tables resolve cleanly.
- **Diagnostics:** log redacted stream-lookup failure codes to `9 Settings → Session
  diagnostics` so exported sanitised reports (`E`) capture real lookup causes.
- **Home ASCII jukebox:** lower the full 10-line cabinet threshold to 32 terminal rows
  for laptop windows and redesign the compact cabinet as a symmetric 6-line arched
  jukebox with speaker grille and ASCII fallback.
- **Settings version:** display `JukeboxCli v<version>` in the `9 Settings` header
  and Session diagnostics row.

## 2.0.0-beta.1 — Pre-release (audio/lyrics/themes, video/SponsorBlock, podcasts/servers & desktop hooks)

- **Audio & sleep tools:** native `mpv` ReplayGain (`off`/`track`/`album`), separate
  `@jukebox-norm` loudness normalisation filter (bypassed by default), playback speed
  (`0.5×`–`2.0×`, pitch-locked, live-safe), and 10s sleep-timer fade-out restoring
  configured volume on pause.
- **Lyrics & themes:** per-track synced lyrics offsets (`[`/`]`/`{`/`}`/`\`), full-screen
  lyrics view (`e` / Commands), explicit local `.lrc` sidecar saving (`s`), and
  Catppuccin Mocha, Tokyo Night, Rosé Pine, Gruvbox Dark, Nord, Dracula, and Match
  Omarchy palettes with automated WCAG contrast verification.
- **YouTube & video:** prefer original creator audio over AI auto-dubs, live `mpv`
  audio/subtitle track switcher, Picture-in-Picture (`ontop`), opt-in SponsorBlock
  auto-skip with undo, signed-out YouTube Music Quick Picks & Moods (`M`), Song Radio
  and opt-in Autoplay, debounced search suggestions, local Watch Later (`w`), and
  Save Queue as Playlist (`S`).
- **Podcasts & Music Servers:** Podcasts (`K` — Apple Podcasts directory + RSS/Atom
  subscriptions reusing resume/speed) and read-only Navidrome/Jellyfin/Subsonic
  servers (`J` — mode-`0600` tokens, zero credentials in session/history JSON).
- **Desktop hooks:** profile-scoped control socket CLI (`--ctl`, `--bar`, `--play`),
  opt-in debounced desktop track notifications, and scoped Linux MPRIS2 helper.
- Independent interaction inspiration from Phaenna, pova, SoulWave, Musinator and
  Cloofy; no upstream source or artwork copied.

## 1.9.0 — Player polish and listening tools

- Compact Home cabinet/mini-player, optional sidebar and balanced Clean player.
- Extend draft palette previews to interface chrome/lists/menus and add contrast
  checks. Broaden small cover shelves without changing the user's saved items.
- Audio format telemetry, cancellable sleep timers and bypass-default 10-band EQ
  using a separate labelled mpv filter alongside live-spectrum analysis.
- Commands palette, chapter navigation, pointer hover and bounded timeline/volume
  dragging; retain custom shortcut conflicts, text editing and mouse preferences.
- Bounded per-media resume points/Continue, Resume/Start again video actions,
  rich result columns and opt-in metadata-only audio size estimates.
- Optional process-owned Mac notifications and Linux logind sleep observer;
  pause/disconnect without wake auto-play, plus low-power visual controls.
- Independent interaction ideas from Musinator, TubeTUI and Cloofy. Details and
  acceptance limits: [listening tools](docs/listening-tools.md).

## 1.8.2 — Anonymous YouTube status and accurate failure reasons

- Label no-profile mode Anonymous / cookies optional, with an explicit keep-
  anonymous choice in Settings. Don't select a browser or rewrite preferences.
- Distinguish source verification, rate limits, restricted items, JavaScript
  solver failures, unavailable content and generic refusal in playback and
  pasted YouTube metadata. Never expose raw extractor URLs/profile paths.
- Only report a cookie-read failure when the request actually used cookies.
  Keep explicit one-item cookie-free retry and separate caches unchanged.
- Add no-profile audio/video, failure classification and cookie-setting tests.
  No source-verification bypass or guarantee of anonymous access is implied.

## 1.8.1 — Sharp Home thumbnails

- Render native recent/station thumbnails together with the featured cover on
  supported terminals, retaining block/simple fallbacks and foreground priority.
- Keep artwork at its decoded width beside long titles, preventing wrapped
  thumbnail rows from overlapping headings and neighbours.
- Preserve photographic Foot/Sixel colours with an adaptive 256-colour palette.
- Restore new/moved cell images after Ink flushes loading frames; retain unchanged
  images between frames and clean up each native image independently.
- Patch the development-only source-map-js dependency to 1.2.2.
- Promote the accepted preview to the shared Linux/Mac stable release and Mac
  Homebrew tap. No new system dependencies or automatic preference changes.

## 1.8.1-dev.3 — Sharp Home thumbnails together (source preview)

- Replace the forced block thumbnails with native recent/station images on
  supported terminals. Paint disjoint covers together, using separate Kitty IDs
  and retaining foreground priority for overlapping player views.
- Preserve photographic Sixel colours with ffmpeg's adaptive 256-colour palette.
  Keep existing block/simple fallbacks and fixed artwork dimensions.
- Paint after Ink's actual output flush, restoring newly loaded or moved cell
  images without retransmitting unchanged images every frame.
- Add a read-only real-terminal Home fixture for simultaneous covers and
  hide/restore acceptance. No new system dependency or stable/Homebrew release.

## 1.8.1-dev.2 — Keep thumbnail rows inside their tiles (source preview)

- Keep artwork boxes at their decoded width. Long titles no longer shrink Home
  thumbnails, wrap their pixel rows or paint over panel headings and neighbours.
- Extend the Home regression to check complete artwork rows with long titles.

## 1.8.1-dev.1 — Home artwork compatibility (source preview)

- Render Home's small recent/station thumbnails as blocks so they remain visible
  together alongside the native featured cover on Mac and Linux terminals.
- Update the development-only source-map-js lockfile entry to patched 1.2.2.
- Refresh the Linux handover for the shared 1.8 series. Stable/Homebrew stay 1.8.0.

## 1.8.0 — Setup that isn't hidden, and a livelier Home

- Add Home's u Setup & extras, available on first run: explicit click/wheel/off
  mouse choices, artwork colours, decorative motion and direct Settings links.
  Keep existing preferences; a dismissible checklist never blocks listening.
- Show recent cover tiles, station logos and a larger current/recent cover in
  roomy layouts. Keep text fallbacks and compact keyboard-accessible layouts.
  Share opt-in artwork accents with Player, including appearance overrides.
- Animate only the jukebox grille, slowly and decoratively, when playing with
  reduced motion off. Stop on pause/loading/help/unmount; no extra audio analysis.
- Show Mac projectM installed status in setup, an explicit install confirmation,
  recent progress steps and failure/retry feedback. Preserve an existing working
  pack and never launch downloads from merely visiting Home/setup.
- Correct stale Mac fullscreen documentation and explain optional setup.

## 1.7.0 — Home dashboard and cookie-free retry

- Replace Home's plain menu with responsive quick-launch cards, local/queue/
  station counts, current listening, grouped recents and saved stations. Preserve
  the jukebox mark, compact windows, first-run choices and explicit play/download.
- Add Retry without cookies after cookie-read failures: error-bar mouse action,
  player c menu and Home keyboard/mouse action. Keep mode, seekable position and
  queue; never change saved cookie preferences or silently downgrade authentication.
- Keep anonymous/configured stream caches separate. Anonymous consent lasts for
  the current item only, is not persisted, and resets on a new selection/next item.
- Preserve stable Home selection across history updates and avoid full-dashboard
  redraws on clock ticks. Improve mouse focus and explain the active mouse mode.
- Generate documentation previews with isolated fixture profiles and terminal
  widths matching the layout, not real stations or account data.

## 1.6.2 — Video sound and browser cookies

- Retain selected HLS soundtracks whose codec is not yet identified, and
  explicitly attach missing external audio after the video playlist loads.
- On the existing single YouTube playback retry, prefer an HLS soundtrack
  where available instead of repeating a blocked direct-audio link.
- Find numbered, Developer Edition, ESR and custom Firefox profiles, including
  profiles.ini locations. Keep automatic Firefox/Chrome and manual profile
  selection available even when enumeration finds nothing; explain access errors.
- Invalidate stream links when cookie selection changes, distinguish cookie-read
  errors from source blocking, and validate cookie-file paths before saving.
- Show the active mouse mode in Settings and explain that wheel mode does not
  enable clicks. Click controls remain opt-in; existing preferences are retained.
- Strengthen real-player acceptance to check decoded audio output, not just a
  selected track and advancing video clock.

## 1.6.1 — YouTube video playback fix

- Play YouTube's separate video/audio formats through one mpv process, with
  combined-format and silent-video fallback. Playing does not download media files.
- Expire cached links when either stream expires, refresh failed loads once,
  and clear external audio when returning to audio or another queue entry.
- Keep useful format, authentication, unavailable-video and timeout reasons in
  the player and diagnostics without exposing extractor output or signed URLs.
- Add a real mpv video smoke check for Mac/Linux: offline fixtures by default,
  with an explicit YouTube URL for online playback and mode-switch acceptance.

## 1.6.0 — YouTube video browsing and listening controls

- Add a dedicated YouTube Videos section (Y): general video search, Enter for
  video, a for audio, result columns and a compact landscape thumbnail/details
  card. i toggles the preview; small terminals use the compact list.
- Remember independent Music Discover/YouTube searches and last successful results
  across restarts: 30 recent searches and up to 100 cached results per catalogue.
  h or clickable Recent searches repeats/clears queries; cached restore stays local
  while thumbnails may load separately. Refresh to retrieve fresh pagination.
- Add anchored context menus across listening lists and Now Playing, plus
  single-click play/open and clickable Settings choices. Left-click stays
  audio-first. Known YouTube/video items offer Play audio / Play video; downloaded
  YouTube audio can stream its original video while retaining its saved file.
- Keep navigation available during search typing, isolate menu controls and
  preserve the visible list beneath pop-ups. Downloads reject live broadcasts
  explicitly and clean up their own yt-dlp/ffmpeg groups on cancellation or exit.
- Move Settings last, brighten aligned sidebar icons and number sections in order:
  5 Now Playing, 6 Queue, 7 Music Discover, 8 Radio / URL, 9 Settings. H Home,
  Y Videos and keys 1–4 remain; 0 restarts playback.
- Add Linux ZIP/folder MilkDrop imports and optional Original / En D packs;
  fullscreen effects capture JukeboxCli's mpv audio by default, with system audio
  selectable. Player mouse controls and bounded memory diagnostics work on Mac/Linux.
- Load React production mode before packaged UI imports to avoid retaining
  development render-timing entries. Preserve the production redraw guard in
  installation/prepublish checks. Longer memory/GPU and physical Mac video/terminal
  acceptance remain ongoing; no universal leak-free or platform-parity claim.

## 1.5.0 — Player polish and playlist continuation

- Show all appearance/keyboard settings when space allows, and retain selection
  after toggles or returning from editors. Add position hints for short windows.
- Optional artwork previews for library tracks/collections and downloaded
  playlists, with settled selection and a frozen preview while filtering.
- Optional Clean player layout with larger art, quieter controls and an editable
  Up Next subset; the full queue remains available at 7.
- Player theme editor: live sample, transparent/solid background, border style,
  high contrast and accent overrides, explicit Save and Escape to discard.
- Custom player/transport/queue shortcuts with collision checks, dynamic help
  and a reset option. Text input, navigation and Ctrl+C remain protected.
- Opt-in online playlist queue continuation with bounded requests, cancellation,
  stale-result rejection and manual retry. No automatic music downloads.
- Allow lyrics/search panels to open in narrow, artwork-focused player layouts.

## 1.4.0 — Portable playlists, genres and diagnostics

- Add Settings → Session diagnostics: bounded player/download error logs,
  refresh/scroll and an explicit sanitised report export. No automatic uploads.
- Add Playlists `I`/`E`: preview/import and export JSON or extended M3U files.
  Keep mixed queue order, local music-relative paths and stable stream URLs.
  Skip missing/unsupported entries; never download, autoplay or overwrite exports.
- Add genre browsing to Library `B`, genre search/details, downloaded genre
  metadata and an explicit cancellable read-only local-tag scan in Settings.
- Add opt-in artwork-derived player colours, j/k vertical navigation and mouse
  selection for song lists/queue/sidebar. Existing controls remain the default.
- Add opt-in near-end Discover pagination, bounded to 10,000 results and stopped
  on an empty continuation. Playback and downloads remain explicit.

## 1.3.1 — Studay FM stations

- Add `S` in Radio / URL for Studay FM, StuLoFiDay, Yacht Zone, Tokyo Jazz and
  C'est Magnifistu, with public station artwork. Pasting the Studay FM website
  also reveals all five; a direct mount resolves to its named station.
- Browsing presets makes no audio connection or download. Enter plays, A/P
  queues, and f saves a favourite using the existing radio controls.

## 1.3.0 — Library browsing and multi-track queueing

- Browse the library by songs, artists or albums with `B`, retaining search and
  source filters. Enter opens collections; Escape goes back.
- Mark library tracks with `x`, clear marks with `X`, then append with `A` or
  queue next with `P`. Batch insertion preserves displayed order and current
  playback, including shuffle. No bulk delete or automatic downloads.
- Preview highlighted-track metadata with `i`; responsive text details work
  without terminal image support. Inspired by FurqanHun/mpv-music.

## 1.2.0 — MilkDrop on Mac and Linux

- Add optional Mac fullscreen projectM 4 effects for macOS 14.4+, with a verified
  Cream of the Crop preset/texture installer in Settings or `--install-visualizer`.
  Capture only the existing mpv process, load a real preset before showing the
  window, and close the companion if its parent exits. No M/headphones intro.
- Update the project description and README for macOS and Linux support.
- Make preset-pack UI tests wait for rendered states instead of fixed delays.

- Remove the brief M/headphones startup animation completely: a private Linux
  frontend selects a valid preset before the first draw, replacing the delayed
  keyboard shortcut. Wait for native readiness and report startup failures.
- Build the patched frontend during Arch fullscreen setup, retaining upstream
  source/licences; add `--install-linux-visualizer` for explicit setup/rebuild.

- Add optional Linux Cream of the Crop downloads with verified archives, required
  textures and retained upstream notices; choose Classic, Cream or a combined
  shuffled collection in Settings → Player appearance → MilkDrop packs.
- Add `--install-preset-pack cream-of-the-crop` and `--preset-pack` commands.
  Missing extra packs fall back to Classic; normal startup never downloads packs.
- Make the Arch installer install missing core tools plus projectM/Classic by
  default. Add `--no-visualizer`, `--with-cream-of-the-crop`,
  `--with-browser-cookies` and `--no-system-deps` options.

- Remove the need for compositor-specific intro-skipping shortcuts on Linux.

## 1.1.1 — Stop orphaned background playback

- Tie mpv's lifetime to JukeboxCli on macOS and Linux, so a crash, closed
  terminal or forced app exit cannot leave an invisible radio player running.

## 1.1.0 — Fullscreen MilkDrop effects on Linux

- Add an optional projectM graphics window with evolving MilkDrop-style effects
  in real fullscreen while playback and the compact terminal visualiser continue.
- Open it with uppercase `F` in Now Playing or from Settings → Player appearance.
- Capture the active PipeWire/PulseAudio output monitor without changing the
  default microphone or opening a second copy of the song.
- Skip projectM's branded M/headphones introduction, start on a shuffled
  community preset and clean up the companion process when JukeboxCLI exits.
- Keep projectM optional; ordinary startup, playback and terminal visuals work
  unchanged when `projectM-pulseaudio` is absent.

## 1.0.4 — Safer Linux installs and terminal paste

- Keep large terminal pastes inside JukeboxCli as a single paste event, so a
  `q` chunk cannot quit the app and leave the remaining text for the shell to
  execute. Intentional pastes still work in text fields and first-run setup.
- Fall back to `$HOME/.local` when npm's configured global prefix is not usable
  by the current user, so the documented Arch source install works without
  running the JukeboxCli installer as root.
- Exercise the automatic user-prefix path through the independent install and
  reinstall smoke test on Linux CI.
- Refresh Vitest to the patched 4.1.11 line and record exact esbuild install
  script approvals, clearing the npm audit finding and npm 12 review warnings.

## 1.0.3 — Allow slow yt-dlp startup

- Allow 60 seconds for yt-dlp's startup check; a working cold Mac launch could
  exceed the previous ten-second limit and incorrectly fail an update.
- Report timeout, exit code or termination instead of guessing antivirus was
  responsible. Remove the old soundcli name from the update error.
- Add regression coverage for a successful 10.073-second startup and failures.

## 1.0.2 — Mac visualiser enabled by default

- Enable the live audio visualiser on normal Mac launches, as on Linux.
- Keep lowercase `v` for visualiser styles and uppercase `V` for decorative motion.
- Exercise the default launch in the real mpv smoke test; retain an explicit off switch.
- Let onboarding test input handlers attach before sending keys on CI.
- Includes the independent yt-dlp updates below; 1.0.1 was not published as Latest.

## 1.0.1 — Independent yt-dlp updates

- Allow app-managed nightly/stable yt-dlp on Homebrew installations without
  replacing Homebrew's copy or changing mpv/ffmpeg ownership.
- Show the active executable and next-launch choice in Settings, with a system
  provider option to switch back. Failed updates don't save a new preference.
- Check staged executables can start, serialize update attempts, and apply
  updates on restart rather than replacing a running extractor.
- Doctor reports provider, requested channel, installed and pending versions.

## 1.0.0 — First production release (2026-09-14)

- Promote the accepted macOS and Linux player to a stable release.
- Use one shared code history for both platforms and repository mirrors.
- Make update.sh executable so the documented source-update command works.
- Keep existing music, profiles and preferences unchanged.

- Fill very wide queue panels so row highlights and the time column reach the
  right border instead of stopping at the old 104-cell cap.

## 0.1.1-beta.4 — Linux acceptance and listening choices (2026-09-13)

- Release the accepted Linux artwork, visualisers, radio directory, balanced
  player and Chromium GNOME-Keyring fix.
- Add stable/nightly managed yt-dlp selection with immediate updates and
  managed version/channel diagnostics. Nightly is the app-managed default.
- Add ten first-party Radio Browser quick channels and three additional themes:
  Ember, Ocean and Forest.

- Use GNOME Keyring explicitly for Linux Chromium-family cookies when its
  Secret Service socket is present; retain yt-dlp's actual reason in the
  download log when a recognised rate limit pauses the queue.
- Give very wide player screens a balanced 45/55 split, artwork up to 56
  columns × 24 rows, aligned panel bottoms, a taller spectrum and queue rows
  capped for easier scanning. Outline draws distinct hollow band meters instead
  of a long stepped contour.
- Put wide player and queue shortcuts in one shared footer below the divider,
  separated by `│`; queue confirmations and errors stay inside its panel.
- Add Radio Browser under `9`: browse popular stations, genres/tags or countries,
  or search by station name. Results stay temporary until explicitly saved.
- Fix `B` popular browsing: preserve its intentional blank query instead of
  accidentally searching Radio Browser for a station named `Untitled`.
- Show the real eight-band visualiser for live radio, and restore Sixel station
  artwork after a changing broadcast-metadata row erases its terminal cells.
- Use sharp Sixel artwork automatically in Foot. Incremental screen updates keep
  unchanged image rows stable while the player and visualiser animate; block
  artwork remains available as a compatibility override.
- Enable the hands-on accepted live visualiser by default on Linux. Lowercase
  `v` cycles Classic Peak, Smooth, Bass Mirror, Outline, Bricks and Mosaic;
  `JUKEBOXCLI_VISUALIZER=0` restores the static waveform. macOS remains opt-in.
- Detect Chrome, Chromium, Edge, Brave and Firefox cookie profiles in their
  standard Linux locations.
- Prefer the distribution ffmpeg/ffprobe pair on Linux, avoiding crashes seen
  when the generic static build opens HTTPS artwork on some systems.
- Prefer a site's touch icon when its advertised social image is only a generic
  favicon, recovering stations with a broken root favicon URL.
- Prioritise artwork and the live visualiser in a compact Player instead of
  repeating the full queue, which remains available in section `7`.
- Centre-crop letterboxed embedded covers before text/Sixel rendering.
- Document source installation, updates, profile paths and terminal behaviour on
  Linux, including an Arch Linux quick start.
- Add x64 Linux install checks and platform-appropriate Node.js installer errors.

## 0.1.1-beta.3: Settings crash fix

- Fix the React hook-order crash when opening Download pacing or running a
  library conversion. Keyboard hooks now run consistently across settings pages.
- Add regression tests for pacing edits, reopening settings and an empty-library
  conversion. Download speeds and pacing defaults are unchanged.

## 0.1.1-beta.2: Temporary command-line options

- Keep command-line download options temporary for the current launch, including
  output directory, cookies and format. Startup and unrelated Settings changes
  no longer save them. Streaming reads the effective launch settings too.
- Clarify the help text. Older saved values aren't reset automatically because
  they cannot be distinguished from deliberately saved preferences.

- Credit funstuie-bit as a package contributor while retaining the upstream author
  and original MIT notice.
- New source/package installs provide only `jukeboxcli`, without the old
  `soundcli` command alias.

## 0.1.1-beta.1: First tagged prerelease (2026-09-11)

- Keep the player border and transport visible in short windows when the waveform loads.
- Show the player's measured duration in the current queue row. Other queue entries
  keep their stored durations; music files and library tags are unchanged.
- Publish a tagged Mac prerelease with installation instructions and a demo.
- Fresh-install and real-terminal checks for this build remain pending user testing.

## 0.1.0-dev.15: Native Terminal artwork and diagnostics

- Default Apple's Terminal to a simple disc/radio drawing instead of pixelated
  cover art, without loading cover images. `JUKEBOXCLI_ART=blocks` opts back into
  pixel artwork; `JUKEBOXCLI_ART=simple` selects drawings in any terminal.
- Preserve inline artwork in supported terminals and the artwork hide/show control.
- Give yt-dlp's version probe up to 15 seconds for cold startup and distinguish
  timeouts, process exit failures and launch errors in doctor output.
- Add a guide to the fork's additions and credited inspirations.

## 0.1.0-dev.14: Stream duration and history (2026-09-09)

- Keep known duration when resolver/mpv reports no usable duration; real positive
  engine duration still wins, live radio remains untimed.
- Record successfully started streams and radio alongside local plays; History and
  Home can replay them without downloading. Stable metadata is saved privately;
  transient media URLs and headers are excluded. Legacy history remains readable.
- Removing a stream from History does not stop playback or remove stations/queue entries.
- Source installer checks runnable mpv before installing JukeboxCli, installs missing
  mpv through Homebrew on Mac, and stops with visible errors if setup fails.
- Build-only `--check` does not install system dependencies. Node remains a prerequisite.
- No background Mac Homebrew installation on app launch; detect standard Homebrew
  mpv locations even when absent from the terminal PATH.

## 0.1.0-dev.13: First impressions and iTerm2 (2026-09-09)

- Listening-first welcome and H Home: online search, radio/URL, local music and
  optional downloads. Roomy Home adds recent local tracks, saved stations and
  current playback text; no automatic playback/download or sign-in.
- Original static ASCII-outline/Braille-grille jukebox, plain ASCII opt-in,
  responsive small-screen layout and regenerated branded SVG previews.
- Fresh profiles use JukeboxCli folders; existing legacy profiles/custom paths
  stay put, portable override wins, no automatic copying/merging/moving.
- iTerm2 inline PNG renderer, live capability/cell-size checks, 480px bounded
  payload, full-frame lifecycle, explicit text fallback/renderer label and doctor
  environment diagnostics.
- Idle player says Stopped; clearer empty Library actions, explicit muted colours
  in entry screens, no-sign-in-needed discovery label, branded request identifier.

## 0.1.0-dev.12: Mac controls and installation (2026-09-09)

- mpv-native media keys routed through JukeboxCli's full queue; descriptive system
  title, stop-as-pause, optional bridge fallback and JUKEBOXCLI_MEDIA_KEYS=0 opt-out.
  System identity remains mpv; no new native helper.
- Read-only --doctor; independent package installer with --prefix/--check,
  dirty-checkout-safe fast-forward update script, source-relocation/reinstall smoke.
- Managed system tools mode for Homebrew: no automatic binary fetch/update,
  with pinned source-formula packaging and Mac architecture CI.

## 0.1.0-dev.11: Search inside Now Playing (2026-09-08)

- S opens local/online search in both player layouts; l: local, s: songs,
  v: videos, default local. Existing signed-out discovery service reused.
- Results replace queue/lyrics without stopping playback; Enter plays, A/P
  append/next, d explicitly invokes existing download flow. No implicit downloads.
- Esc restores previous panel; queue cursor and lyrics browsing position retained.
  / still searches lyrics there, and searches music in the queue panel.
- Captured keyboard prevents typing from changing transport/navigation/queue;
  abort on edit/close/hide, stale-response guards, bounded/deduplicated results.

## 0.1.0-dev.10: Smarter matching and focused lyrics (2026-09-08)

- Explicit online-disabled prompt; no misleading plain-lyrics status before load.
- Exact lookup, then mastering-label/primary-artist fallback constrained by
  duration. Preserve live/remix/edit distinctions; ambiguous results need selection.
- / manual LRCLIB search, artist/title/album/duration choices, Enter selects,
  Esc cancels, R retries while respecting provider cooldown. Chosen lyrics are
  cached against the original song; mismatched/unknown timing is plain only.
- O explicitly opens lyrics.ovh Artist - Song lookup, plain/unverified and
  separately labelled. Never automatic, no new installation dependency.
- Centred cell-aware wrapping, active lyric plus two neighbouring lines each
  side, dimmed context; scroll/follow controls retained. Genuine enhanced-LRC
  timestamps underline the current word; no inferred word/letter animations.
- Search captures keyboard input without seeking, pausing or changing queue;
  stale/hidden requests are cancelled. Normalised selections survive offline.

## 0.1.0-dev.9: Optional lyrics (2026-09-08)

- Player l toggles queue/lyrics without seeking; ←/→ retain transport controls.
- Adjacent local LRC first, private bounded offline cache, then optional LRCLIB
  exact-metadata lookup. L explicitly enables network lookup; default is off.
- Timed lines follow mpv position/seeks, plain fallback and instrumental state.
  Radio uses conservative Artist - Song metadata and never claims synchronisation.
- Scroll/follow controls, cancellation on hide/track change, small-panel bounds,
  identified sequential provider requests, timeout and Retry-After handling.

## 0.1.0-dev.8: Station artwork refresh and removal (2026-09-08)

- Website rediscovery atomically refreshes metadata on existing exact-URL
  favourites, keeping names/URLs and previously saved artwork if none is supplied.
- Update artwork on matching queued/playing radio without reconnecting, renaming
  or adding occurrences. Enriched session metadata survives restart.
- g opens a website artwork-refresh prompt, prefilled when a website is known.
- x/d removal is visible in the footer; named confirmation, y accepts/esc cancels.
  Removal never deletes music or changes current playback/queue.

## 0.1.0-dev.7: Player layout polish (2026-09-08)

- Top-align the content-height player with the queue; remove centring and the
  expanding blank gap. Waveform is one/two rows rather than a five-row slab.
- Compact FILE/NET/LIVE TYPE column replaces repeated source prefixes in titles,
  retaining separate selected/playing markers and cell-correct Unicode widths.
- Sidebar, footer and top navigation hints use explicit palette colours; Calm
  also styles navigation chrome, without changing terminal preferences/background.
- No saved-station or playback metadata migration. Old station entries without
  artwork metadata still use the fallback; this is not an artwork repair release.

## 0.1.0-dev.6: Clearer player and radio presentation (2026-09-08)

- Capped, vertically centred player card beside full-height Playback queue;
  title/artist/broadcast text above bounded artwork, stacked small-window layout.
- Original radio/disc text fallback when artwork is missing; optional decorative
  animation, disabled by default and stopped for paused/hidden/loading views.
- LOCAL/ONLINE/LIVE queue labels, separate selected/playing/paused markers,
  saved-station guidance and duplicate-occurrence feedback without queue deduplication.
- Persisted Lavender/Calm player palette (T), reduced motion (V), and a scrollable
  Settings appearance page. Other app sections/terminal background are unchanged.
- Original terminal drawings and implementation; existing music, favourites and
  queue order are preserved.

## 0.1.0-dev.5: Website feed detection (2026-09-08)

- Paste station websites or PLS/M3U lists in o/R, then select a discovered feed.
  Static audio/player links only; cancellable 15-second/1-MiB/12-result limits.
  HLS stays a single feed. No script execution, recursive crawling or bulk probes.
- Known DKFM and requested Deeper Shades Radio Garden links; not general Radio
  Garden support. Website-advertised station artwork persists with favourites.
  DKFM's known stream still has no artwork.
- f/t naming starts empty: type replacement or enter to retain current name.
  Rename updates playing/queued radio without reconnecting; same-URL favourites
  retain names on rediscovery. Existing favourites/music are not migrated/deleted.

## 0.1.0-dev.4: Play URL and internet radio (2026-09-08)

- Global o Play URL and visible 9 Radio / URL. Single YouTube video/Shorts/live
  links, direct HTTP(S) audio and explicit live radio; enter play, A/P queue.
  No downloads or library import required; existing idle/running queues retained.
- Named radio favourites, deduplicated/renamed by URL, atomic private persistence,
  confirmed removal and visible corruption errors; isolated-profile support.
- Live status without duration/seeking/restart; space disconnects/reconnects,
  station-supplied song metadata, no speculative radio prefetch, paused offline
  restore and queue-preserving EOF/disconnect errors. YouTube metadata enrichment
  detects live broadcasts. Direct sources never use browser cookies/yt-dlp.
- Clearer Discover/idle streaming hints; paged, scrollable, terminal-bounded help.
- Fixed immediate-paste field initialisation and one-off playback replacing an
  idle queue. URL validation, credential-free labels and documented persistence.

## 0.1.0-dev.3: Player presentation (2026-09-07)

- Two-panel player: artwork/details/waveform left, full-height editable queue
  right. Artist/title/duration columns, solid selection, slate borders and
  lavender/blue player text; compact layout on smaller screens.
- Kitty PNG artwork after protocol and cell-size probes; longest edge 1024px,
  original proportions preserved, largest online thumbnail preferred. Block
  fallback uses contain/padding instead of cropping; b toggles artwork.
- Image cleanup across help, embedded/expanded player switches, resize and exit.
  Chunked/cached PNG transmission, placements after Ink redraw, cursor preserved.
  tmux/screen fall back safely.
- Multi-row whole-track waveform with separate progress. Trailing semicolon/year
  tidied for display only; no library/file mutation.

## 0.1.0-dev.2: Streaming and public discovery (2026-09-07)

- Visible Discover (8): signed-out YouTube Music search, five result types,
  album/artist/playlist browsing, pagination, stream/queue/download actions.
- Mixed local/remote queues, next-track preparation through mpv, cancellable URL
  resolution, one refresh on rejected media URLs and visible retry/skip errors.
- Stream thumbnails, explicit saved/streaming state and remote session v2 restore
  without network access until play. v1 sessions remain readable; music is unchanged.
- Corrected numbered navigation inside drill-downs and stale next-ready status.

## 0.1.0-dev.1: First JukeboxCli development build (2026-09-07)

- Visible Now Playing (6/m) and Queue (7), persistent shortcut hints and JukeboxCli branding.
- Append/play-next from track lists; select, reorder, remove and confirmed clear in the listening queue. No music deletion from queue actions.
- Queue, order, position, volume, shuffle and repeat restored paused; missing files dropped and moved files resolved through the library.
- Cover loads independently of waveform; editable queue replaces the passive up-next list. Dedicated Queue remains available in smaller windows.
- mpv loads wait for file-loaded; pause is applied before load. Pending loads are cancelled on stop/quit.
- Independent JUKEBOXCLI_HOME profiles and isolated test storage. Existing soundcli paths remain compatible.
- Dependency audit findings resolved in the lockfile. Distribution import check uses syntax parsing instead of matching UI strings.
