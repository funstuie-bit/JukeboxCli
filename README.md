<div align="center">

<img src="docs/assets/hero.svg" alt="JukeboxCli: local music, YouTube search and live radio. For macOS and Linux." width="820">

**A terminal music player for macOS and Linux.** Local files, YouTube search and live radio in one editable queue.

[![Release](https://img.shields.io/github/v/release/funstuie-bit/JukeboxCli?label=stable&color=b8a5ed)](https://github.com/funstuie-bit/JukeboxCli/releases/latest)
[![Mac install checks](https://github.com/funstuie-bit/JukeboxCli/actions/workflows/mac-install.yml/badge.svg?branch=main)](https://github.com/funstuie-bit/JukeboxCli/actions/workflows/mac-install.yml)
[![Linux install checks](https://github.com/funstuie-bit/JukeboxCli/actions/workflows/linux-install.yml/badge.svg?branch=main)](https://github.com/funstuie-bit/JukeboxCli/actions/workflows/linux-install.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-8fb9ed.svg)](LICENSE)

[Install](#get-going) · [Controls](#first-run) · [Artwork](#artwork-and-terminals) · [Visualisers](#themes-and-visualisers) · [Credits](#credits)

![JukeboxCli demo](docs/assets/jukeboxcli-demo.gif)

</div>

I started this as a boredom project and it got slightly out of hand. JukeboxCli now
plays local music, searches YouTube Music without an account, handles live radio and
keeps the lot in one editable queue. Streams stay streams unless you choose to save
them. There are lyrics, cover artwork and live visualisers too, with optional
fullscreen MilkDrop effects on Mac and Linux.

**New in 2.0.4:** comprehensive library and download lifecycle hardening —
writer-locked staging ownership with file-identity verification on resume and
cleanup, unified pause/cancel/shutdown handling, ordered locking and verified
copies during library moves, linear two-phase exclusive migration protecting
local aliases and concurrent replacements, safer reconcile/conversion/wipe, and
installer/media-server reliability fixes.

**New in 2.0.3:** major performance pass across startup, playback, and large
libraries — lightweight 9 KB CLI fast-path (`--bar` / `--ctl` / `--version`),
2-minute cached native system `yt-dlp` probes, async local session restore,
isolated 20 Hz spectrum redraws, skipped unused FFmpeg waveform decodes, cached
wrapped lyrics, faster wide-text row formatting, incremental `.progress`
checkpoints for big queues, cached Music Servers tabs (`R` refresh), safer
reused-listing library rescans, and single-pass bulk download controls.

**New in 2.0.2:** **Music Servers (`J`)** now supports **`albums by artist`**
sorting on Navidrome/Subsonic/Jellyfin, remembers your preferred server view
(`recent` / `albums by artist` / `artists` / `playlists`), lifts the 200-artist
cap, and adds **Artist → Albums → Tracks** drill-down with cursor preservation.

**New in 2.0.1:** animated multi-colour **Neon Wurlitzer** Home jukebox cabinet
(layered theme/artwork colours, chasing bubble tubes, spinning vinyl dome, and
compact glowing EQ bars with plain-ASCII fallbacks) and automatic HLS video+audio
fallback when YouTube returns HTTP 403 on a direct HTTPS video stream.

**New in 2.0.0:** ReplayGain + optional loudness normalisation, playback speed
(`0.5×`–`2.0×`) with pitch lock, 10s sleep-timer fade-out, per-song lyrics sync
offsets (`[`/`]`), full-screen lyrics (`e`) and explicit local `.lrc` saving (`s`),
six new contrast-tested themes (Catppuccin Mocha, Tokyo Night, Rosé Pine, Gruvbox
Dark, Nord, Dracula) plus **Match Omarchy**, original creator YouTube audio first
(avoiding AI auto-dubs), live audio/subtitle track switching, video Picture-in-Picture
(`ontop`), opt-in SponsorBlock auto-skip, signed-out YouTube Music Quick Picks &
Moods (`M`), Song Radio & opt-in Autoplay, live search suggestions, local Watch Later
(`w`) & Save Queue as Playlist (`S`), **Podcasts** (`K` — Apple Podcasts search + RSS
feeds), read-only **Music Servers** (`J` — Navidrome / Jellyfin / Subsonic),
remote-control CLI (`--ctl`, `--bar`, `--play`), opt-in desktop track notifications,
scoped Linux MPRIS2 D-Bus service (`org.mpris.MediaPlayer2.jukeboxcli`), Linux
keyring cookie-error recovery, 64 MiB `yt-dlp` JSON buffer for large YouTube videos,
visible version in Settings, and a restored arched ASCII jukebox cabinet on laptop
screens. Available from source on Linux and macOS, and via Homebrew on macOS.

**New in 1.9.0:** compact Home/mini-player, command search, sleep timers, EQ,
audio details, per-item resume, chapters and pointer dragging. Press **Ctrl+K**
for Commands, **Ctrl+E** for Listening tools, **Z** for mini mode and **Ctrl+B**
to toggle the sidebar. Existing custom bindings win. See
[listening tools and controls](docs/listening-tools.md) for the details and limits.

**Cookies are optional.** Public YouTube links are tried anonymously when no
browser/file is selected. Version **1.8.2** makes that mode explicit and separates
source verification, rate limits, restricted items and tool errors from actual
cookie-read failures. Updating doesn't enable or clear browser access. YouTube
can still demand verification on a particular connection; anonymous playback
cannot be guaranteed for every video or network.

Version **1.8.0** makes the optional setup easier to find. Press **u on Home** for
mouse clicks, artwork colours, decorative motion and fullscreen effects. Home
gets cover-led recent listening, station tiles and a larger cover when there's
room. Existing preferences stay as they are; nothing installs itself. Available
from source and Homebrew on Mac, and from source on Linux.

Version **1.8.1** shows sharp native Home thumbnails alongside
its featured cover on supported terminals, with block artwork as the fallback.
Long titles truncate without squeezing images. Foot/Sixel artwork uses adaptive
colours and survives asynchronous image loading and hide/restore. It also patches
a build/test dependency. Available from source on Linux and Mac, and Homebrew on Mac.

Version **1.6.0** gives **YouTube Videos its own sidebar section**.
Press **Y** (Shift+y) to open it, type a search and press Enter. On the results,
**Enter plays video** in its own window; **a plays audio only**. Music Discover
stays on **7** and keeps Enter for audio. Press **c** or right-click a result in
click mouse mode for queue, download and details actions. In Now Playing,
**c or right-click** opens pause/resume, previous/next, volume, audio/video and
fullscreen effects actions. **Left-click plays audio or opens an item** in Home, Library,
History, playlists, discovery, radio and the queue. Right-click offers **Play audio**
and **Play video** for YouTube items and recognised video files/URLs, plus the
usual queue actions. Downloaded YouTube audio uses the original online video for
**Play video**; audio playback still uses the saved file. Radio and audio-only
items keep **Play**. Settings and their
submenus also respond to a single left-click. Enable **Home → u Setup & extras → Mouse clicks**, or **Settings → Keyboard and mouse → Mouse: click**
for right-click menus; **c** works in every mouse mode. Menus pop up over the
existing player or results near your click, without replacing the screen or
moving the list. **Escape**, **c** or a click outside closes them. Sidebar clicks stay active
while typing a search. **Enter** searches; **Escape** or the clickable cancel hint
leaves the field. Music Discover and YouTube Videos now keep their recent searches
and last successful results after restarting. Press **h** outside the search field,
or click **Recent searches** while typing, to repeat or clear saved searches.

Every sidebar section has a coloured icon in a fixed-width column, with brighter
labels for readability; YouTube Videos uses a coloured clapperboard. Plain terminals use aligned ASCII fallbacks. Settings sits last, separated from the
listening sections. Number keys now follow the reordered list: **5 Now Playing**,
**6 Queue**, **7 Music Discover**, **8 Radio / URL**, **9 Settings**. Home stays
**H** and YouTube Videos stays **Y**; keys 1–4 are unchanged.

Video results show title, channel, duration and small video/live/queued symbols.
A compact thumbnail/details card follows the highlighted video on wider terminals.
Its border fits the contents and thumbnails keep their full landscape framing;
**i** toggles it, and smaller windows automatically keep the compact list.
Each section saves up to 30 recent searches and 100 results from its last successful
search, including selection. Saved results reopen without rerunning the search;
thumbnails may load separately.
**/** and Enter refresh them and restore pagination. Collection drill-down remains
session-only. **/** edits search; Escape leaves typing. In Now Playing (**m**), **W**
switches the current item between audio and video. Closing the video window
stops the item and leaves the CLI open. See [controls and limits](docs/video-playback.md).

Playing or browsing online music does not add it to your library. Downloads only
start when you ask for one. **Live broadcasts are play-only**: Download shows a
clear refusal instead of silently recording an endless stream. Finished videos
and archived broadcasts can still be downloaded. Cancelling a download or
closing JukeboxCli also stops that download's yt-dlp/ffmpeg helpers, without
stopping unrelated players.

## Get going

**Linux (Arch):**

```sh
sudo pacman -S --needed git # only needed if git is missing
git clone https://github.com/funstuie-bit/JukeboxCli.git
cd JukeboxCli && ./install.sh
jukeboxcli
```

**macOS (Homebrew):**

```sh
brew tap funstuie-bit/jukeboxcli https://github.com/funstuie-bit/JukeboxCli.git
brew install funstuie-bit/jukeboxcli/jukeboxcli
jukeboxcli
```

Homebrew installs the required tools. On Arch, the source installer installs missing
system dependencies, including projectM and its basic Classic presets, before building.
Other source installs need Node.js 22+, npm, mpv and ffmpeg already available.
On Linux, a system-owned npm prefix makes the installer use `$HOME/.local`;
ensure `$HOME/.local/bin` is on your `PATH`. Don't run the app installer with sudo.

Run `jukeboxcli --doctor` to check an install
without opening the player. Other distributions, PATH notes and troubleshooting are
in the [Linux install guide](docs/linux-install.md) and the
[macOS install guide](docs/mac-controls-and-install.md); the full detail is
[below](#install-in-full).

## What it does

- Plays local files, YouTube results, direct audio links and live radio.
- Keeps local, online and live tracks in one persistent queue. On launch,
  the player checks saved local files in parallel so the interface stays
  responsive while a slow drive answers.
- Searches inside Now Playing: `S`, then `l:` for local music, `s:` for songs or `v:` for videos.
- Searches songs, videos, albums, artists and playlists without a YouTube login.
- Shows sharp cover artwork in Ghostty, Kitty-compatible, iTerm2 and Sixel terminals, with text and block fallbacks elsewhere.
- Runs a live visualiser by default on Mac and Linux, with six styles you can cycle using `v`.
  The meter updates independently of the queue and lyrics. Expanding lyrics hides the meter and pauses its screen updates.
- Offers optional Mac and Linux fullscreen effects powered by projectM/MilkDrop presets.
- Supports local LRC files and optional online lyrics. Playback updates reuse the
  wrapped lyrics until the text, sync mode or panel width changes.
- Downloads from YouTube and SoundCloud, and imports music from supported Spotify links.
  When you add several playlists, the download queue reuses its duplicate checks as each list arrives.
- Handles shuffle, repeat, queue editing and listening history. mpv supplies playback and macOS media-key support.

[What's different?](docs/whats-different.md) covers what I added to soundcli, the
ideas borrowed from ytkew and Mousiki, and where the radio, search and lyrics
features ended up.

## New in 1.5

Version 1.5 adds optional artwork previews while browsing, a Clean player
layout with Up Next, a preview-and-save theme editor, custom shortcuts and online
playlist queue continuation. Available on Mac and Linux, including Homebrew.
Existing defaults stay unchanged. Enable the visuals in Settings → Player
appearance; shortcuts and continuation live under Keyboard and mouse.
See [controls and limits](docs/player-polish.md).

The appearance and keyboard menus show all options when the window has room.
Toggles keep your selection in place; smaller windows show a scroll position.

Also includes 1.4's [portable playlists, genre browsing and diagnostics](docs/library-and-diagnostics.md),
artwork colours, j/k navigation, mouse play/open controls and Discover pagination.

## First run

JukeboxCli opens on Home. Search online, browse internet radio or open your local
music. You don't need a library or a sign-in to get started.

### Home dashboard

Home puts music search, YouTube videos, radio, local music, the queue and downloads
in quick-launch cards when there's room. It shows current listening and local/
queue/station counts, with recent plays and saved stations below. Use arrows and
Enter, or click in mouse-click mode. Right-click a recent item/station for play
and queue actions. Roomy windows show cover tiles and a larger current/recent
cover; missing artwork has a quiet text fallback. **Artwork colours** applies
your cover's accent to Home and Player. With decorative motion enabled, the
jukebox's grille lights animate while music plays; they aren't an audio meter.
The jukebox drawing stays; small windows use a compact list. Opening Home
doesn't search providers, start music or download media. Supplied online
thumbnail URLs may load separately, using the terminal's existing artwork mode.

Press **u** for **Setup & extras**, including on first launch. Pick mouse clicks,
wheel-only scrolling or keyboard-only controls, then choose colours/motion if
you fancy them. Shift-drag selects terminal text in click mode. The Home setup
checklist can be dismissed; **u** still opens the page afterwards. Nothing here
is required to listen. Cookies and projectM stay optional and ask first.

![Home dashboard with fictional offline fixture data](preview/home-dashboard.svg)

This is a generated layout preview, not a real music collection.

### Library browsing

Browse by song, artist, album or genre, including Homebrew installs.

In Library (`1`), press `B` to cycle **songs → artists → albums → genres**. Enter opens a
collection; Escape returns to the collection list. Search and source filters still
work. Missing tags appear under Unknown artist/album/genre; browsing never moves files.
Use Settings → Scan genre tags to read genres from existing local files.

Background rescans reuse the audio files listed in each folder, saving a separate
check per file on network drives. If a folder can't be read, JukeboxCli keeps
the index and tries again on the next scan. A completely empty drive can mean
a disconnected share. JukeboxCli keeps those entries until audio is visible
again, except when it saw the sole file disappear from the same library folder.
Deleting tracks in the app still updates the index immediately.

On a track, `x` toggles a mark and `X` clears marks. `A` appends the marked tracks;
`P` puts them next, in displayed order, without interrupting playback. With no
marks, A/P acts on the highlighted track as before. Marks clear after queueing or
changing the search, source or browse view, so hidden selections aren't queued by
accident. Enter still plays the highlighted track; Space still pauses/resumes.

Press `i` to show/hide details for the highlighted track. Details sit beside the
list in wide windows, below it in narrower windows, and hide in short windows.
This is a text preview, so it also works in terminals without image support.

In Playlists (`2`), press `I` to preview a [portable playlist](docs/library-and-diagnostics.md).
Imports check up to 16 local files at a time and keep the original order and duplicates.
A stream-only preview skips the local path index.

### Main controls

Use `jukeboxcli --bar` for a status bar or `jukeboxcli --ctl status --json`
for scripts. These commands skip loading the dashboard and report an interrupted
reply as soon as the player closes the connection. After a build, run
`node scripts/bench-cli.mjs` to measure startup with a local test socket.

**Mouse clicks are opt-in.** Press **u on Home → Mouse clicks**, or open **9 Settings → Keyboard and mouse → Mouse**
and choose **click** for left-click play/open and right-click actions. The default
**wheel** setting scrolls only; **off** disables mouse input. Shift-drag selects
terminal text in click mode.

Listen to [Studay FM](https://www.studayfm.com/): press
`8`, then `S` for Studay FM, StuLoFiDay, Yacht Zone, Tokyo Jazz and C'est Magnifistu.
You can also paste the website with `R` to find all five feeds. Enter plays;
`A`/`P` queues; `f` saves the highlighted station. Nothing plays or becomes a
favourite automatically. These are public live streams with static station artwork;
track metadata uses the existing radio player, not the site's programme schedule.

| Key | Action |
| --- | --- |
| `7`, then `/` | Search YouTube Music |
| `Y` | Open YouTube Videos and search |
| `Enter` / `a` in Videos | Play video / audio only |
| `o` | Play a YouTube or direct audio URL |
| `8` | Open radio and saved stations |
| `8`, then `M` | Browse quick radio genre channels |
| `8`, then `S` | Browse the five Studay FM stations |
| `8`, then `B`, `g` or `c` | Browse popular radio, genres or countries |
| `8`, then `/` | Search for a station by name |
| `1` | Open the local library |
| `m` or `5` | Open Now Playing |
| `6` | Open the queue |
| `9` | Open Settings |
| `u` on Home | Setup & extras: mouse, colours, motion and optional projectM |
| `space` | Play or pause; reconnect live radio |
| `?` | Show the full key guide |

Use `A` to append a selected track and `P` to play it next. In the queue, `u` and
`D` move an entry, `x` removes it, and `X` clears the queue after confirmation.

![Now Playing and the editable queue](docs/assets/player.png)

<details>
<summary>Home screen</summary>

![JukeboxCli Home](docs/assets/home.png)

</details>

## Artwork and terminals

Ghostty, Kitty-compatible terminals, iTerm2 and Sixel terminals can display
high-resolution cover artwork. Foot selects Sixel automatically, and incremental
screen updates keep the image in place while the player and visualiser move.

![JukeboxCli in Ghostty with cover artwork](docs/assets/ghostty-artwork.png)

Apple's built-in Terminal gets a text drawing instead. It's basic, but the
pixelated covers weren't doing much for it. Other terminals without image support
still use block artwork.

![JukeboxCli in Apple Terminal with the text fallback](docs/assets/terminal-no-artwork.png)

Press `b` in Now Playing to hide the artwork. `JUKEBOXCLI_ART=blocks jukeboxcli`
forces the fallback renderer, which also brings back pixel artwork in Apple's
Terminal if you prefer it. `JUKEBOXCLI_ART=simple jukeboxcli` uses the text drawing
in any terminal.

## Themes and visualisers

Press `T` in Now Playing to cycle Lavender, Calm, Ember, Ocean and Forest.

![Colour swatches for Lavender, Calm, Ember, Ocean and Forest](docs/assets/themes.png)

The live audio visualiser runs by default on **Mac and Linux**. Lowercase `v`
cycles Classic Peak, Smooth, Bass Mirror, Outline, Bricks and Mosaic.
Uppercase `V` controls decorative motion, not the audio visualiser.

**Fullscreen MilkDrop effects are optional on Mac and Linux.** The projectM
companion opens a separate graphics window while music and the terminal
visualiser continue. Press uppercase `F` in Now Playing once it's installed.
On **macOS 14.4+**, **Home → u → projectM fullscreen pack** opens an install
confirmation for projectM 4, Cream of the Crop presets and MilkDrop textures.
It downloads about 61 MB, builds locally, and may install CMake through Homebrew.
Apple's Command Line Tools and audio-recording permission are needed. The Mac
companion captures JukeboxCli's mpv audio, without a virtual audio driver.
Progress and failures stay visible; a failed install offers an explicit retry
and keeps a previous working pack. It is never installed by entering Home.
See the [Mac setup](docs/mac-visualizer.md), [Linux setup](docs/linux-install.md)
and [visualiser notes](docs/visualiser-prototype.md). Linux defaults to mpv-only
capture, with system-output capture available as an explicit setting.

## Music Servers

In **J**, switch tabs with **[** and **]**. For quicker return visits, the app
reuses a non-empty tab of up to 10,000 rows for five seconds while you browse
that server. A **Cached** label marks reused results. Press **R** to clear all
tabs and reload the current one. Leaving the server, changing accounts or a
failed request clears the saved tabs. Nothing is written to disk for this cache.

## Radio

Radio searches the community Radio Browser catalogue. In section **8**, press **M**
for quick channels, **B** for popular stations, **g** for genres/tags, **c** for
countries or **/** to search by station name. Quick choices cover Lo-fi, Synthwave,
Ambient, Chillout, Jazz, Classical, House, Drum & Bass, Reggae and Rock. They are
ordinary Radio Browser tag searches, not bundled or copied station feeds. Directory
results stay temporary until you explicitly save one with **f**.

## Status and limits

**Current release: [1.9.0](https://github.com/funstuie-bit/JukeboxCli/releases/tag/v1.9.0).**
Adds compact layouts, shared theme previews, listening tools, commands, pointer
dragging, per-item resume and chapters. Download-size estimates are opt-in;
platform sleep/output detection has device-specific limits. One Mac/Linux
release, one player and the same mixed-source queue.
Anonymous playback is a valid default, not incomplete setup. Source failures now
have specific, safe messages instead of generic advice to configure cookies.
Sharp native Home thumbnails appear together; long titles keep artwork aligned,
and Foot/Sixel colours retain photographic detail.
Adds discoverable optional setup, cover-led Home visuals and clearer projectM
install/retry feedback. Keeps explicit cookie-free playback recovery. Includes
1.6.2's video soundtrack fixes and broader browser-cookie selection.
Includes 1.6.0's video browsing, saved searches, thumbnail preview, audio/video
menus and mouse controls, plus Linux preset imports and isolated fullscreen audio.
Restart after updating; music and settings are kept.
[Release notes](docs/releases/1.9.0.md).
[Changelog](CHANGELOG.md).

Automated install checks run on Apple Silicon and x64 Linux. Intel Macs and other
Linux architectures aren't part of those checks. Playback and UI checks use
isolated fixtures, not a real music or browser profile.

A few limits are worth knowing:

- YouTube Music discovery uses an unofficial signed-out API and may need maintenance when YouTube changes it.
- There is no YouTube Music account login, liked-music sync or personalised radio.
- Radio availability, artwork and metadata depend on the station. DRM and general Radio Garden browsing are not supported.
- Online lyrics are optional and coverage varies. Local `.lrc` files work offline.
- macOS system media controls are supplied by mpv, so the system may label the player as mpv.

Saved radio or audio URLs can include private query tokens. Treat your JukeboxCli
profile files as private.

With 256 or more queue entries, JukeboxCli saves position changes in a small
`listening-session.json.progress` file alongside the queue. Normal exit saves
up to 50,000 queue entries. For longer queues the player shows a notice
and saves the current track and upcoming tracks in play order, filling any
remaining space with previous tracks. After a crash, the player uses the latest valid position
that matches the saved queue. The full snapshot refreshes whenever the saved
position changes by a minute, so older versions or a missing progress file
leave you within a minute of the last successful save.

<h2 id="install-in-full">Install in full</h2>

<details>
<summary><strong>Linux · other distributions, PATH and Sixel</strong></summary>

<br>

JukeboxCli supports 64-bit Linux and needs Node.js 22 or newer, mpv and ffmpeg.

If npm's configured global directory is system-owned, as it normally is with Arch's
npm package, the installer automatically uses `$HOME/.local`. Ensure
`$HOME/.local/bin` is on your `PATH`; the installer prints the installed path.

For other distributions, install Node.js 22+, npm, mpv and ffmpeg, then use the
same source installation commands. See the
[Linux install guide](docs/linux-install.md) for package-manager examples, profile
paths and troubleshooting.

Foot uses sharp Sixel artwork automatically. The live visualiser is on by default
on Linux; press `v` in Now Playing to cycle Classic Peak, Smooth, Bass Mirror,
Outline, Bricks and Mosaic. Use `JUKEBOXCLI_VISUALIZER=0 jukeboxcli` if you prefer
the static waveform. Now Playing only asks FFmpeg to analyse the whole track for
that waveform when the live visualiser is off and the panel fits.

</details>

<details>
<summary><strong>Mac and Linux · optional fullscreen MilkDrop-style effects</strong></summary>

<br>

For a separate, old-school Winamp/MilkDrop-style fullscreen window:

**Mac (macOS 14.4 or newer)**

Available in 1.2.0, including Homebrew installs.

```sh
jukeboxcli --install-visualizer
```

Or choose **Settings → Player appearance → Install Mac fullscreen pack**.
This is a separate opt-in install, not part of a normal JukeboxCli install. It
builds projectM 4 and includes the **Cream of the Crop** pack (9,795 presets)
and MilkDrop textures. Expect about 61 MB of downloads and 135 MB installed,
plus CMake if it needs installing through Homebrew. Apple Command Line Tools
are required; the first build can take a few minutes.

Start music, then press uppercase `F` in Now Playing. Allow audio-recording
permission if macOS asks. The companion taps only JukeboxCli's existing mpv
player, not your microphone or other apps. It doesn't save or upload audio,
start a second stream, or need a virtual audio driver.

A real shuffled preset is loaded before the window appears, with no projectM
M/headphones intro. `N` or `Space` moves to the next preset; `Esc` or `Q` closes
the window without stopping the music. Presets change roughly every 30 seconds.

[Mac setup, permissions and removal](docs/mac-visualizer.md)

**Linux**

The Arch installer includes projectM and its basic Classic presets. To add it
to an older or minimal installation:

```sh
sudo pacman -S --needed projectm-pulseaudio libpulse gcc make pkgconf qt5-base
jukeboxcli --install-linux-visualizer
```

Then press uppercase `F` in Now Playing, or choose **Settings → Player appearance →
Fullscreen effects**. JukeboxCli selects the active PipeWire/PulseAudio output
monitor, opens a shuffled preset fullscreen and leaves the terminal player and
compact visualiser running. Close the graphics window with `Alt+F4` to return.
JukeboxCli builds a private Qt/PulseAudio frontend that selects a valid preset
before its first frame. There is no delayed shortcut and no M/headphones intro.
First setup downloads ~53 MB of verified upstream source and keeps the patched
source/licences alongside the companion (~112 MiB). The system projectM binary
is unchanged. This requires libprojectM 3.1.12 and Qt 5; the Arch installer handles
the build automatically.
Because this first implementation listens to the active system output, audio from
other applications can also affect the animation.

**Extra packs are optional downloads.** Open **Settings → Player appearance →
MilkDrop packs** to download **Cream of the Crop** (9,795 presets plus 67 textures;
~14 MB download, ~140 MB installed), then choose Classic, Cream of the Crop or
Combined/shuffled. Close an open fullscreen window and press `F` again to apply.
No pack is downloaded during ordinary startup or playback. A missing extra pack
falls back to Classic with a message. Some presets render differently on projectM
3; use `Ctrl+R` in its window to skip a preset, or switch back to Classic.

From the command line:

```sh
jukeboxcli --install-preset-pack cream-of-the-crop
jukeboxcli --preset-pack classic # switch back without deleting the extra pack
```

Installer choices: `--with-cream-of-the-crop` downloads/selects the extra pack;
`--no-visualizer` omits the native fullscreen package; `--with-browser-cookies`
adds Chromium/GNOME Keyring support; `--no-system-deps` leaves system packages to
you.
See [pack details and provenance](docs/linux-preset-packs.md).

</details>

<details>
<summary><strong>macOS · the formula, installing from a clone</strong></summary>

<br>

The Homebrew tap is the project's own formula, not part of Homebrew's main
collection. It builds from source and installs Node, mpv, ffmpeg and yt-dlp. It
uses a specific tagged release, so it won't pick up every commit on GitHub. The
[install guide](docs/mac-controls-and-install.md) lists the version it installs.

To install from a clone instead:

```sh
brew install node
git clone https://github.com/funstuie-bit/JukeboxCli.git
cd JukeboxCli
./install.sh
jukeboxcli
```

You need Node 22+ and Homebrew before running the macOS source installer. It
installs mpv if needed and builds a command you can run from anywhere (moving the
cloned folder won't break it). The app can download its own yt-dlp and ffmpeg
copies on first launch.

</details>

<details>
<summary><strong>Updating</strong></summary>

<br>

Homebrew install (macOS):

```sh
brew update
brew upgrade jukeboxcli
```

Source install (macOS or Linux):

```sh
cd JukeboxCli
./update.sh
```

`update.sh` refuses to overwrite a checkout with local changes.

</details>

<details>
<summary><strong>Downloads and cookies</strong></summary>

<br>

In the playlist picker, **Download all** now matches large selections in one
pass through the account’s playlists before fetching tracks.

Choose the audio format, quality, output folder, delays and retry count. You can
use cookies from your browser or a Netscape-format `cookies.txt` file.

In **9 Settings → Cookies**, choose the profile signed into YouTube. Firefox
numbered, Developer Edition, ESR and custom profiles are supported. If none are
detected, **Firefox / Google Chrome · automatic profile** lets yt-dlp locate one,
or choose **Enter browser / profile** (for example `firefox:/path/to/profile`).
Automatic selection may pick a different profile from the one you signed into;
use an explicit profile when needed. Detection checks profile locations, not
login state. yt-dlp reads cookies only when you explicitly play or download.
An access/decryption error may require terminal permissions or another browser.
Cookie selection is private and changing it invalidates cached stream links.

Public videos often work without cookies. If configured cookie extraction fails,
choose **Retry without cookies** on Home, click its error-bar action, or press
**m**, then **c** for the player action. This explicitly retries the current item
without cookies; it keeps your queue, mode and position where seekable, and
doesn't save a Settings change. Mode switches keep that item's choice. The next
item/new selection or app restart uses your configured cookies again. Restricted
videos may still fail anonymously. Downloads retain their own configured cookies;
there is no silent anonymous fallback.

```sh
jukeboxcli --format mp3 --cookies-from-browser chrome:Default "https://..."
jukeboxcli --output-dir ~/Music/MyLibrary --quality 5 @somehandle
```

In Downloads, press `[` to pause the queue and `]` to resume it. Large batches
update together, and active downloads keep their partial files.

Settings → Download pacing controls the pause between downloads (1–3 seconds by
default) and retry count. These delays aren't a transfer-speed limit. Cookies help
with access to a source; they don't guarantee faster downloads.

Command-line options apply only to the current launch. Change a preference in
Settings to save it for future launches. Playing and downloading during that launch
use the temporary options; changing an unrelated setting won't save them.

On Linux, Chromium-family cookie selections use GNOME Keyring when its Secret
Service is present, so yt-dlp can decrypt the signed-in browser session instead of
silently falling back to anonymous requests.

Run `jukeboxcli --help` for the full list. Spotify support imports music from
supported links; it is not Spotify streaming.

</details>

<details>
<summary><strong>yt-dlp release channels</strong></summary>

<br>

Settings → yt-dlp updates lets you choose **App-managed nightly**, **App-managed
stable**, or **System / package manager**, including on Homebrew installs. Startup
checks allow up to 60 seconds for a cold yt-dlp launch and report timeout or
process errors if the downloaded copy cannot run.

For a native system yt-dlp binary, repeat launches reuse a successful version
check for up to two minutes. The app still checks PATH and execute permission.
Changing the executable triggers a fresh check. Scripts, library loader
overrides and `--doctor` always run the version check. If only a shared
library changes, a quick restart may detect the failure on first use.

Homebrew's copy remains the default until you opt in. Selecting an app-managed
channel downloads and checks a separate copy in JukeboxCli's cache; restart to
apply it. Selecting System switches back on the next launch without deleting the
cached copy. Failed updates leave the saved choice unchanged.

This choice affects only yt-dlp: Homebrew still manages mpv and ffmpeg. Automatic
app-managed updates also stage for the next launch, so running downloads and stream
lookups aren't interrupted. `jukeboxcli --doctor` reports the selected provider,
installed app version, requested channel and any pending update, plus system tools
on PATH. See the
[Homebrew and Mac acceptance notes](docs/mac-controls-and-install.md).

</details>

## Development

```sh
npm ci
JUKEBOXCLI_HOME="$HOME/JukeboxCli-demo" npm run dev
npm test
npm run typecheck
npm run build
```

The codebase is TypeScript, React and Ink. mpv handles playback; yt-dlp and ffmpeg
handle online media and conversion.

Run `TERM=xterm-256color NODE_ENV=production node --import tsx scripts/bench-row-rendering.tsx`
to time queue redraws and video row formatting with generated data. Add
`--max-opt=0` before `--import` to run the same checks with V8 optimisations disabled.

The live visualiser is enabled by default on Mac and Linux. Press lowercase `v` in
Now Playing to cycle styles; uppercase `V` controls decorative motion instead. See
the [visualiser notes](docs/visualiser-prototype.md) for how it works and its
limits.

Want to change something? Read [CONTRIBUTING.md](CONTRIBUTING.md) before opening a
pull request.

**More detail:** [Feature status](FEATURES.md) &middot;
[Home, profiles and artwork](docs/first-run-and-home.md) &middot;
[Online listening and radio](docs/listening-online.md) &middot;
[Lyrics](docs/lyrics.md) &middot;
[Install and macOS controls](docs/mac-controls-and-install.md) &middot;
[Linux installation](docs/linux-install.md) &middot;
[Architecture](docs/architecture.md) &middot;
[Roadmap](docs/roadmap.md) &middot;
[Changelog](CHANGELOG.md)

## Credits

JukeboxCli began as a fork of [baairon/soundcli](https://github.com/baairon/soundcli).
Its library, playback and download foundations are still here, and the original MIT
notice is retained.

[dtDhruv/ytkew](https://github.com/dtDhruv/ytkew) and
[itzender5820/mousiki](https://github.com/itzender5820/mousiki) influenced the
artwork-led player and queue presentation.
[FurqanHun/mpv-music](https://github.com/FurqanHun/mpv-music) inspired the new
artist/album browser, multi-track selection and browsing details. These are
implemented in JukeboxCli's existing stack, not a port of its Rust code.
[Cabritto-Corps/Orpheus](https://github.com/Cabritto-Corps/orpheus) inspired the
1.5 browsing previews, cleaner layout, editable themes/shortcuts and playlist
continuation. These are independent TypeScript implementations; no Orpheus
source code or assets are included.
[bjarneo/cliamp](https://github.com/bjarneo/cliamp) inspired the classic peak meter,
the wider family of visualiser styles and the idea of searching the community Radio
Browser directory. Those features and the terminal drawings were implemented for
JukeboxCli's own TypeScript/Ink/mpv stack; no source code or assets were copied from
those projects.
Interaction ideas in 1.9.0 and the post-1.9.0 source preview were independently
inspired by [Musinator](https://github.com/smanookian/musinator),
[TubeTUI](https://github.com/polblancoo/tubetui),
[Cloofy](https://github.com/parda21/cloofy),
[pova](https://github.com/P0r0ro/pova),
[SoulWave](https://github.com/AquaA1/SoulWave) and
[Phaenna](https://github.com/abdullah-binmadhi/Phaenna). All implementations are
independent TypeScript/mpv code; no upstream source code or artwork is copied.

[projectM](https://github.com/projectM-visualizer/projectm) supplies the optional
fullscreen renderer and MilkDrop-compatible effects. The Mac companion links
its LGPL-licensed renderer separately and downloads the
[Cream of the Crop presets](https://github.com/projectM-visualizer/presets-cream-of-the-crop)
and [MilkDrop textures](https://github.com/projectM-visualizer/presets-milkdrop-texture-pack)
on request, retaining their upstream notices. The Linux frontend is a separate
package. [Radio Browser](https://www.radio-browser.info/)
supplies the community station directory.

Released under the [MIT License](LICENSE).

## Version 1.6: packs, controls and memory diagnostics

Linux now supports confirmed ZIP/folder MilkDrop imports and optional MilkDrop
Original / En D downloads, plus fullscreen audio isolated to JukeboxCli by default.
Click mode adds player transport, seek and volume controls on Mac and Linux.
Session diagnostics records local memory trends once a minute. See
[setup, controls and limits](docs/visualiser-and-diagnostics.md).
Version 1.9.0 is available from source and the Homebrew tap.

Packaged startup uses React production mode to avoid retaining development render
timing records during long sessions. Linux and macOS share the same release;
long-duration memory acceptance remains open (see [Linux handover](docs/linux-development-handover.md)).
