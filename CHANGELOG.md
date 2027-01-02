# Changelog

## v2.6.1

### Playback

- Added **TLS connection -> Automatic playback recovery** (enabled by default; based on #7 by @mikhaillazukov): automatically switches to the backup CDN or reloads the stream at the saved position (or live edge for live streams) after 8 seconds of stalled buffering, and performs a single fresh-stream retry if playback remains stalled (10 s for in-flight switches, 18 s after a full player reload).
- Adapted stall detection for Tizen 2.4 WebKit MSE behavior (tracks YouTube player `BUFFERING` state even when `video.readyState` remains 3–4 without firing `waiting`/`stalled`, and re-arms recovery after seeks via `timeupdate`).

## v2.6.0

### QUIC / HTTP/3 Transport

- Added native QUIC v1 + HTTP/3 transport (BBR congestion control, multiplexed connection pooling, certificate verification, binary `POST` streaming, and local asset proxy support) inside the existing NaCl module.
- Added a **QUIC / HTTP/3** mode selector in **TLS connection -> QUIC / HTTP/3** with three options:
  - **Fallback (on TCP/TLS failure)** *(default)* — uses TCP+TLS first and automatically switches to QUIC/H3 when a TCP/TLS handshake fails or stalls.
  - **Priority (fallback to TCP/TLS)** — uses QUIC/H3 first and falls back to TCP+TLS on handshake failure or timeout with per-host cooldown.
  - **Off (TCP/TLS only)** — disables QUIC completely (also disabled automatically when **Force TLS 1.2** is selected).
- Added `QUIC/H3` transport reporting in the player protocol overlay, **TLS connection** status summary, and diagnostic recorder.

## v2.5.7

### Network and CDN

- Added automatic fallback to YouTube's backup CDN host (`mn` / `fvip` with `fallback_count=1`) on network/TLS failures, `HTTP 503` errors, and 7-second pre-header stalls, with temporary backup host pinning and a toggle in **TLS connection -> Backup YouTube CDN** (enabled by default).
- Reset tracked TLS state on cross-host redirects.

### Playback and UI

- Added a **Switch server** action to the player settings menu showing the active CDN location; the first press switches to the backup CDN host and the second requests another server while preserving playback position and pause state.
- Added compact CDN location display (e.g. `CDN: FRA→SVO`) to the player overlay with an independent toggle in **Player indicators -> Show CDN server** (enabled by default) and sanitized 3-letter tags in diagnostic logs.
- Hid YouTube's dismissible unsupported-device banner on legacy TVs without affecting regular error alerts.

## v2.5.6

### Startup and Network

- Fixed automatic fallback to the NaCl proxy when the startup HTTP check fails.
- Extended the startup timeout for proxied YouTube scripts to accommodate slower connections.
- Preserved detected proxy routes when reselecting Auto mode.
- Fixed stale stylesheet URLs after switching proxy modes.

### Playback

- Fixed SponsorBlock markers disappearing when YouTube moves the progress bar to a new watch page and subsequently replaces it.

## v2.5.5

### Network and thumbnails

- Released pending requests when the NaCl module stops responding to cancellation or redirects.
- Refreshed cached thumbnail and seek preview URLs when switching proxy modes.
- Allowed Auto mode to retry stalled image checks, skipped scripts, stylesheets and fonts during image detection, probed direct YouTube TLS on startup so blocked scripts switch to the NaCl proxy within 6 seconds without false reloads on high-latency links, and raised local proxy timeouts (`45s` upstream / `60s` connection) for large lazy scripts.
- Expanded pre-header transient TCP drop retries to additional read-only YouTube endpoints (`get_setting`, `get_watch`, `config`, `account_menu`, `accounts_list`, `reel_item_watch`) and pre-header `TCP write`/`connect`/truncated drops.

### Playback and settings

- Restored SponsorBlock markers when YouTube replaces the watch page.
- Prevented Mini Player from applying the previous video's position to a newly selected video.

## v2.5.4

### Network and thumbnails

- Added an optional local loopback (`127.0.0.1`) HTTP-to-TLS proxy inside the NaCl module (`Mbed TLS 3.6.7`) for allowlisted YouTube thumbnails (`*.ytimg.com`), avatars (`*.ggpht.com`, `*.googleusercontent.com`), seek preview storyboards, stylesheets/scripts (`www.youtube.com/s/...`, `*.gstatic.com`), and DeArrow thumbnails (`dearrow-thumb.ajay.app`), with per-session random URL path authentication and automatic fallback if local server sockets are unavailable.
- Added **Green -> TLS connection -> Thumbnails & scripts (NaCl)** with three modes: **Auto (only on TLS 1.2 failure)** (default), **Always (via NaCl TLS)**, and **Off**. Auto mode probes each asset host group once on demand and routes only failing hosts through NaCl TLS 1.3/1.2 while updating already visible thumbnails in place.
- Retried transient pre-header TCP disconnects on read-only YouTube API requests (`browse`, `next`, `player`, `search`, `guide`) and capped local proxy upstream concurrency separately from XHR and media playback slots to prevent intermittent network errors while scrolling feeds.

### Playback and UI

- Fixed SponsorBlock progress bar segment markers disappearing on YouTube TV by observing `ytlr-watch-page` (the actual ancestor of the progress bar instead of `ytlr-player-container`), avoiding frozen `0px` overlay height when controls are initially hidden, and aligning markers relative to the visible slider.
- Updated the **TLS connection** header to show negotiated NaCl API, video, and local proxy status cleanly without untranslated `unknown` placeholders.

## v2.5.3

### Playback and UI

- Observed `ytlr-player-container` (and reattached if replaced) in SponsorBlock so segment markers and skip overlays reliably rebuild when YouTube updates player controls.
- Resolved `PlayerService` and `PlaybackPreviewService` on demand when entering Mini Player so PiP still works if YouTube finishes initializing services after startup polling stops.
- Guarded Mini Player entry when playback metadata is missing and rolled back player styles, listeners, and PiP state cleanly on abort.
- Kept retrying subtitle auto-translate menu patching until both the video player and YouTube's `resolveCommand` are ready instead of stopping the retry timer early.

### Network

- Handled missing or throwing NaCl `postMessage` calls during request dispatch by releasing active slots and reporting XHR errors asynchronously instead of throwing synchronously from `xhr.send()` or leaving requests stuck.

## v2.5.2

### Playback and UI

- Kept the main video element visible to address art-track songs stalling at 0:00 on Tizen 3.0 (#1). Confirmed safe on Tizen 2.4 (no Tizen 3.0 TV is currently available for independent re-verification).
- Fixed waking from **Turn off screen** on legacy WebKit so previously hidden UI elements are not forced visible and the player container restores properly.
- Fixed **Launch to on Startup** resetting to `null` on restart.
- Fixed subtitle auto-translate failing with an undefined variable error when the language cannot be inferred.
- Fixed the clock staying hidden after disabling hide-during-playback, stopped leaked intervals in **Who's Watching**, and added null-safety guards across player, PiP, and guide handlers.
- Cleared stale loading/seeking feedback once playback is active and narrowed SponsorBlock DOM observation to the player container.
- Skipped unused Cobalt-only auto frame rate polling on Tizen.

### Localization

- Preserved regional language tags (such as `pt-BR`, `pt-PT`, `es-419`) and completed Brazilian Portuguese translations (#2).
- Fixed the manual SponsorBlock skip prompt displaying a raw translation key (#3).
- Updated and completed Russian translations (#4).

### Network and diagnostics

- Restricted NaCl idle keep-alive socket reuse to idempotent `GET`/`HEAD` requests so `POST` calls do not fail on closed idle sockets without retry.
- Evicted the oldest entries from the NaCl DNS and TLS session caches, cleared cached DNS on handshake failures, and trimmed optional whitespace in chunked transfer sizes.
- Guarded `postMessage` calls when the NaCl module is unavailable and preserved TLS cipher names and `googlevideo.com` hostnames in redacted logs.

## v2.5.1

### Startup

- Fixed startup recovery when the NaCl transport initializes late. The **Restart TizenTube** button now recreates the transport after a failure.

### Playback

- Cleared stale buffering feedback when playback is paused.
- Kept SponsorBlock markers visible when YouTube replaces the progress bar.

### Network

- Released pending XHRs and reported an error when request body preparation fails.
- Returned `null` for Blob responses after network errors or timeouts.

## v2.5.0

### Playback and memory

- Released binary-response buffers and reported XHR errors when final response assembly fails.
- Cleared stale buffering feedback when buffered playback continues or recovers.

### Startup

- Kept the startup watchdog active until the YouTube application initializes, with a restart screen if initialization times out.

## v2.4.1

### Performance

- Accelerated byte-array constructor copies on legacy WebKit while preserving compatibility for other input types.
- Used native parsing for absolute HTTP(S) request URLs to reduce synchronous work in media and statistics handlers.
- Removed redundant playback-request JSON serialization while preserving custom serialization behavior.

### Network and memory

- Filled binary responses with a known content length incrementally to reduce temporary buffering.
- Released response buffers and cleared response metadata when aborting a completed XHR.
- Fixed query-only and fragment-only redirect resolution.

### Playback and queue

- Reattached quality and queue handlers after player replacement and applied saved speed to each current video without permanent polling.
- Fixed queued-video IDs and selected-card tracking for both supported card formats.
- Cancelled stale automatic queue transitions and prevented duplicate transitions after repeated end events.

### SponsorBlock

- Applied enable/disable and category changes immediately, cancelling obsolete pending skips.
- Validated response and segment data before marking SponsorBlock as available, while retaining valid highlight markers.

### Settings and subtitles

- Validated saved settings and recovered invalid values without sharing mutable defaults.
- Kept settings effective for the current session and showed a notification when TV storage could not save them.
- Applied each custom setting in a batch once while preserving native YouTube setting commands.
- Preferred the selected interface language for subtitles and added a fallback for engines without Intl.Locale.

## v2.4.0

- Improved media-response performance on legacy WebKit by restoring native byte-array copying.
- Bounded DeArrow background work, added queue-inclusive timeouts and cancelled pending requests when navigating away.
- Reduced transport queue processing overhead while preserving existing connection limits.
- Fixed SponsorBlock cleanup when leaving playback and reattachment after video-element replacement, while preserving PiP playback.
- Prevented repeated SponsorBlock seeks when the player lands before the requested segment boundary.
- Reduced unnecessary player layout work, constructor searches, skip-timer updates and storyboard observation.

## v2.3.26

- Added a Go to beginning button beside Previous video, seeking the current video to 0:00.
- Aligned binary XHR response buffers with the requesting frame for compatibility with legacy WebKit.
- Added an optional persistent journal of up to 50 problematic Googlevideo domains. Collection is disabled by default and works without a PC or Web Inspector.
- Added a full-screen CDN list with wrapped hostnames, failure details, individual deletion and confirmed clearing.
- Added an optional player counter shown only when the problematic-domain count is greater than zero, plus notifications for newly listed domains.

## v2.3.21

- Disabled extended diagnostics by default while retaining saved user preferences and the live settings toggle.
- Fixed automatic SponsorBlock skipping when segment data arrives late or playback resumes inside a segment.
- Replaced response-order-dependent manual SponsorBlock actions with an independent skip prompt (Yellow / 3 while the player menu is closed).
- Fixed the watched-video filter ignoring its disabled setting and failing to filter lockupViewModel cards.
- Restored Auto, TLS 1.2 only, and TLS 1.3 only modes, with TLS 1.2 as the default.

## v2.3.20 (beta)

- Added correlated XHR completion timings for response assembly and slow synchronous event handlers to investigate playback hitches after media downloads.

## v2.3.19 (beta)

- Added a saved Extended diagnostics toggle, currently enabled by default, with live disabling of detailed network and playback measurements.
- Added correlated network request IDs, track and endpoint labels, native connection-stage timings and completion/cancellation diagnostics.
- Added active-request snapshots during buffering and media pause, seek and rate-change events to diagnostics.

## v2.3.18 (beta)

- Fixed delayed SponsorBlock unavailability reporting by limiting segment requests to 10 seconds instead of the shared 120-second network timeout.
- Canceled unfinished SponsorBlock segment requests when switching videos.

## v2.3.17 (beta)

- Set TLS 1.2 as the default connection mode.
- Fixed the custom playback-speed menu for YouTube's new speed icon while retaining support for the previous icon.
- Reduced network response copying and improved incremental UTF-8 text decoding.
- Improved XHR loading and progress event handling.
- Fixed preferred-quality fallback to the nearest available lower resolution and restored adaptive quality when selecting Auto.
- Reduced duplicate DeArrow requests with caching, lower request priority and cancellation on navigation.
- Fixed the default preferred-codec setting.

## v2.3.16 (beta)

- Fixed premature SponsorBlock skips during buffering and adjusted skip scheduling for playback speed changes.
- Prevented pending telemetry requests from blocking playback and watch-history requests.
- Fixed DeArrow title and thumbnail updates for both supported video card formats.

## v2.3.9

- Added the actual googlevideo TLS protocol in the upper-right corner of the player controls, with an option to hide it.
- Added SponsorBlock availability display modes: hidden, only when unavailable (default), or always.
- Set player indicator defaults to show the TLS protocol and display SponsorBlock status only when unavailable; Auto remains the default TLS mode.

## v2.3.8 — 2026-10-11

- Added TLS 1.3 support for YouTube API requests and video playback on older Tizen TVs.
- Added Auto, TLS 1.2 only, and TLS 1.3 only connection modes.
- Added separate negotiated TLS version indicators for API and video connections.
- Added gzip response decoding and a limited retry for connection resets during the TLS handshake.

## v2.2.0 — 2026-10-10

First release of the Old Tizen fork, based on TizenTube Standalone v2.1.1 with later upstream module changes retained.

- Added standalone YouTube playback with SponsorBlock for the tested Tizen 2.4.0 TV, without a viewing-time computer, proxy or local service.
- Adapted JavaScript and browser APIs to the legacy WebKit runtime; packaged scripts are checked for ES5 compatibility.
- Adapted SponsorBlock seeking to the YouTube player API and retained segment marks during seeking.
- Packaged the release without personal certificates or device-specific signatures; installation requires signing for the target TV.

Tested device: Samsung UE50KU6000 (KU6000 series), Tizen 2.4.0, firmware T-JZL6DEUC-1260.1. No other TV model has been confirmed.
