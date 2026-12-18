# Shaka SDK: ad events gap analysis (Phase 1)

Against `docs/AD_EVENTS_SPEC.md` (core `@fastpix/video-data-core` 1.1.1). Date: 2026-12-10. Analysis only; no code changed.

**Baseline: Shaka 5.x, checked against v5.3.7 source.** `test/index.html:64` still loads 4.12.7. On 4.12.7, interstitials have no `ad-impression` and no `ad-break-ended`, `getAdId()` returns `''`, and `getTimeOffset()` returns 0, so every interstitial break gets the id `pod-0-at-0` and is reported as a preroll. That is recorded as a known limit.

References:
- `AT:<line>` is `src/AdTracking/index.ts`, `IX:<line>` is `src/index.ts`.
- "core" lines are in `src/MonitorMetrics/index.ts` of the core 1.1.1 (`core-updated-sdk-ad-events`).
- Shaka lines are in v5.3.7 `lib/ads/*` and `externs/shaka/ads.js`.
- Paths: **CS** = IMA client-side, **SS** = IMA DAI, **MT** = MediaTailor, **IS** = interstitials (HLS and DASH).

## 0. Shaka 5.x facts the analysis depends on

| # | Fact (v5.3.7) | Consequence |
|---|---|---|
| F1 | Only `ad-started` and `ad-playing` carry `event.ad`. `ad-error`, the quartile events and `ad-complete` carry no ad. `adManager.getCurrentAd()` (ad_manager.js:1055) is set on `ad-started` and cleared on `ad-stopped`. | Read the asset from `getCurrentAd()`, not from the event. |
| F2 | CS raises `ad-started` **twice per ad**: on IMA `CONTENT_PAUSE_REQUESTED` and on `STARTED` (client_side_ad_manager.js:338-343). | Each ad gets two `adplay` dispatches; see gap G1. |
| F3 | `ad-break-started` and `ad-break-ended` exist **only on IS** (1285/1395). CS, SS and MT have no break-end event. CS `ad-content-resume-requested` fires only when `supportsMultipleMediaElements` is false, and that setting now defaults to true everywhere (player_configuration.js:404). | Only IS closes the break correctly today; see G2. |
| F4 | IS raises `ad-impression` then `ad-started`, both **before the media loads** (1478-1479). MT raises `ad-impression` before `ad-started` (722-723). SS raises no impression. CS raises IMA `IMPRESSION` after `STARTED`. | Only CS impressions get through the gate at AT:319-326. |
| F5 | IS plays the ad in a **separate `<video>`** when an ad container is set and the content `video.controls` is false. Otherwise it uses the main element. `getInterstitialPlayer().getMediaElement()` returns whichever element is in use. CS renders inside IMA's container, which is not reachable. SS and MT play in the main element. | Decides who produces `adplaying`, `adpause` and stalls. |
| F6 | `ad-progress` comes from CS only, with `originalEvent.getAdData()` giving `{currentTime, duration}` in seconds. Every ad type has `getDuration()` and `getRemainingTime()`, which return -1 until the ad's media is ready. | A shared poller can give `adprogress` on every path. |
| F7 | No ad type exposes a click-through URL. IS and CS have `hasCustomClick()`. CS `ad-started` carries `sdkAdObject`, the raw `google.ima.Ad`. | `view_ad_click_url` is possible for CS only. |
| F8 | IS ad getters: `getAdId()` returns the creative identifier, else the interstitial id, else `''`. `getTimeOffset()` is 0 for a preroll, -1 for a postroll, and the start time otherwise. `getPodIndex()` is always 0. `getPositionInSequence()` is one-based. | Break ids hold on 5.x; asset ids can be empty. |

## 1. Event mapping

"Today" is what the adapter dispatches. Required behaviour is from spec section 3.

| Shaka event | Paths | Today | Spec requires | Gap |
|---|---|---|---|---|
| `ad-started` | all (CS ×2) | Opens a break if the id is new (AT:218-221): `adbreakstart {break_id, break_position, duration, time_offset, asset_hostname}` (AT:181-192). Then `adplay {break_id, asset_id=getAdId, asset_index=getPositionInSequence, asset_url, asset_duration, ad_id, creative_id, advertiser_name, skip_time_offset}` (AT:251-268). | `adplay` once per ad, index zero-based, asset id stable per ad | **S2**, index one-based (AT:255). **G1**, the CS duplicate makes a second `adPlay` row, because the core reads the same asset id as a resume (core `isAdResume` 1409-1439). **G3**, an empty `getAdId()` sends no asset id, so a pod collapses into one attempt (spec 6.1). The id is `''` on SS/MT and on IS with no id. |
| `ad-impression` | CS, IS, MT | `adimpression {}` only if armed by `ad-started` (AT:319-326) | `adimpression` when IMA renders in its own element | CS is correct. IS and MT impressions arrive before `ad-started` and are dropped (F4); see G4. |
| `ad-first-quartile` | all | `adDurationResolved {asset_duration, duration}` (AT:284-307); no quartile row | the quartile row, or `adprogress` | **S5** |
| `ad-midpoint`, `ad-third-quartile` | all | not listened to | the quartile rows, or `adprogress` | **S5** |
| `ad-progress` | CS | not listened to | `adprogress {position, duration}` in seconds | **S5**. Other paths need a poller (F6). |
| `ad-complete` | all | `adended {break_id}` (AT:328-331) | adds `asset_id`, `asset_index` | Minor: the asset id is missing. The core falls back to the current ad (core 1626), which is correct on 5.x. |
| `ad-skipped` | all | `adended {break_id}` (AT:336-339) | `adskipped {break_id, asset_id}` | **S1**. Every skip counts as a completion. |
| `ad-paused` | CS, IS, MT | not listened to | `adpause` when the ad is not on the tracked element | **S6**. Only for CS and IS in separate-element mode. On the main element the core already derives `adpause` (core 848-886), so a second one would duplicate the row. |
| `ad-resumed` | CS, IS, MT | not listened to | `adplay` (same asset id), then `adimpression` | **S3**. Same rule as `ad-paused`: separate-element paths only. |
| `ad-clicked` | CS, IS (only with a click-through) | not listened to | `adclick` | **S10** |
| `ad-stopped` | all | not listened to | (break-end signal where no other exists) | **G2**. It is the only break-end signal on CS (multi-element), SS and MT. |
| `ad-error` | CS, IS | `aderror {break_id, asset_id=event.ad?.getAdId, error_source, error_message, error_code}` (AT:346-369) | also `error_fatal`; and when no break is open, send `adbreakstart`, `aderror`, `adbreakend` | **G5**. `event.ad` is always undefined (F1), so no asset id is sent. No `fatal` flag. A CS request failure or empty VAST sends `aderror` with `break_id: undefined` and no break (rule 10). An empty VAST should also produce `adresponse` with count 0 (S4). |
| `ads-loaded` | all (IS once per ad) | bare `adrequest {}` (AT:386-388) | `adrequest` when the request leaves, `adresponse` when it is answered, both with break id and request id | **S4**. IS also sends one bare `adrequest` per ad, which overcounts requests (rule 9.5). |
| `ad-break-started` | IS | not listened to | (the break opens on `ad-started` instead) | Fine. Optional: open the break here on IS. |
| `ad-break-ended` | IS | `adbreakend {duration}` (AT:378-380) | correct | none |
| `all-ads-completed` | CS | `adbreakend` (AT:374-376) | correct, but late | It fires after the **last** break of a VMAP, so the preroll stays open; see G2. |
| `ad-content-pause-requested` | CS and IS, same-element only | not listened to | (none) | none. Optional: open the break here. |
| `ad-content-resume-requested` | CS and IS, same-element only | `adbreakend` (AT:382-384) | correct | none |
| `ad-buffering` | CS | not listened to | none: `adbuffering` comes from the core only | none. It must stay unmapped. |
| `ad-interaction` | CS | not listened to | none | none |
| `ad-cue-points-changed` | all | `prerollScheduled` + `prerollRequested` when a cue starts at 0 (AT:397-404) | `prerollRequested` when the request leaves | Minor: on CS cue points arrive after the response, which is too late for `view_preroll_request_time`. |
| `ad-playing` | IS | not listened to | (candidate impression in separate-element mode; it is the ad's first `play`, not its first frame) | see G4 |

Gaps beyond S1-S10 (G1-G8, used in the batches):
- **G1, CS duplicate `ad-started`.** It produces an extra `adPlay` row and opens the break on `CONTENT_PAUSE_REQUESTED`. Fix: `adplay` only on the `STARTED` one (`event.originalEvent.type`); the break may open on either.
- **G2, the break never closes on CS, SS or MT.** On CS (default multi-element), a VMAP preroll stays open through content until the midroll's `ad-started` or `all-ads-completed`. Content `timeupdate` keeps the idle watchdog awake (spec 6.13), so only the hard cap closes it. With core 1.1.1 this **hides the content's `play`, `pause`, `waiting`, `seeked` and `ended` rows for that whole time** (section 5). Fix: close on CS `ad-stopped` from `CONTENT_RESUME_REQUESTED`, `ALL_ADS_COMPLETED` or an error. On SS and MT, close on `ad-stopped` of the last ad (`getPositionInSequence() === getSequenceLength()`).
- **G3, asset id fallback.** When `getAdId()` is empty, use `${breakId}#${index}` so every ad of a pod is its own attempt.
- **G4, no impression on IS separate-element, SS and MT.**
  - IS separate-element: listen to `playing` on `getInterstitialPlayer().getMediaElement()`.
  - MT: keep its pre-start `ad-impression` and send it after `adplay`.
  - SS: use the first `adprogress` advance (needs the batch C poller).
  - IS same-element is already covered by the core, from the element's `playing`.
- **G5, error attribution.** Asset id from `getCurrentAd()`; `view_ad_error_fatal: true` (on both CS and IS the ad is dropped); wrap the error in a break when none is open.
- **G6, hardcoded SDK version.** `player_fastpix_sdk_version: "1.0.3"` (IX:454), but the package is 1.0.7. Every ad row carries it.
- **G7, listener leak in `destroy()`** (IX:510-516, content side). It attaches a new set of element listeners and removes those, so the originals stay. Out of ad scope; recorded only.
- **G8, no ad QA page.** `test/index.html` has no ads and loads Shaka 4.12.7. There is no automated test (`test/` holds only that page).

## 2. Spec section 11.2 status

| # | Status | Evidence |
|---|---|---|
| S1 skip | **Not done** | AT:336-339 sends `adended` |
| S2 index | **Not done** | AT:255, one-based `getPositionInSequence()` |
| S3 impression / resume | **Partly done** | Impression gate kept (AT:145, 272, 319-326), but it drops IS and MT impressions (G4). No `ad-resumed` handler (AT:8-26). |
| S4 request / response | **Not done** | AT:386-388 bare `adrequest`; no `adresponse` anywhere |
| S5 progress / quartiles | **Partly done** | `ad-first-quartile` only reads the duration (AT:284-307). No quartile rows, no `adprogress`. |
| S6 pause | **Not done** | No `ad-paused` handler (AT:8-26) |
| S7 `adDurationResolved` | **Done** | AT:303-306 |
| S8 preroll order | **Not done** | No holding of early events; dispatches go straight to the core (AT:181, 251) |
| S9 hooks | **Not done** | Only `fetchStateData` and `fetchPlayheadTime` are passed (IX:447-448) |
| S10 click | **Not done** | No `ad-clicked` handler; no `view_ad_click_url` on `adplay` (AT:251-268) |

## 3. Hooks

Passed today: `fetchStateData` (IX:447, 363-436) and `fetchPlayheadTime` (IX:448, 356-360). Missing: `fetchMediaTime`, `fetchAdBreakOpen`.

| Hook | Today | (a) IS, HLS and DASH interstitials | (b) IMA client-side | SS / MT (for reference) |
|---|---|---|---|---|
| `fetchPlayheadTime` | main element `currentTime` (IX:356-360) | **Same-element mode is wrong.** The main element plays the ad, so the playhead jumps to ad time. Fix: hold the content position saved at `ad-break-started` (or `ad-content-pause-requested`) until the break closes. Separate-element mode: the main element is paused, so the value is correct. | Correct: the content element is paused (client_side_ad_manager.js `video.pause()`). | **Wrong.** The stream time includes the ads. DAI has `imaStreamManager.contentTimeForStreamTime` (from `ima-stream-manager-loaded`); MT has no equivalent. See question Q4. |
| `fetchMediaTime` | missing | `getInterstitialPlayer().getMediaElement().currentTime × 1000`; that is the main element in same-element mode | **Not reachable** (IMA's element is hidden). Use `(getDuration() - getRemainingTime()) × 1000` from `getCurrentAd()`, else the main element. | main element `currentTime` |
| `fetchAdBreakOpen` | missing | `true` while the adapter's break is open; `ad-break-started`/`ad-break-ended` are exact | `true` while the adapter's break is open and `getCurrentAd() != null` | same as CS |
| `fetchStateData` `player_is_paused` | main element `paused` (IX:386) | Separate-element mode is wrong: it reads `true` all through the ad. Fix: when `getCurrentAd()?.isUsingAnotherMediaElement()`, use `ad.isPaused()`. | Same fix (CS returns `isUsingAnotherMediaElement` true). | correct |

## 4. Ad paths through `player.getAdManager()` (Shaka 5.x)

Setup is `adManager.setContainers(...)`, then `requestClientSideAds(...)`; IS is created when the manifest carries interstitials.

| Path | Seen? | Events raised | What differs |
|---|---|---|---|
| HLS interstitials (IS) | yes | break-started, impression, started, playing, quartiles, complete, skipped, paused, resumed, clicked*, error, stopped, break-ended, ads-loaded (per ad) | No `ad-progress`. Duration is -1 until `loadedmetadata`. Impression fires before load. Postroll offset is -1. Separate vs same element (F5). VAST interstitials go through the same manager. |
| DASH interstitials (IS) | yes | same as HLS | Only the `urn:mpeg:dash:event:alternativeMPD:insert:2025` / `replace:2025` schemes (the 4.x `:2022` scheme is gone). Position and offset are as for HLS. |
| IMA client-side (CS) | yes | started ×2, impression, quartiles, progress, complete, skipped, paused, resumed, clicked, buffering, interaction, error, stopped, all-ads-completed, ads-loaded `{loadTime}` | Renders in IMA's own element. No break-end event (G2). The request is made by the integrator (`requestClientSideAds`), so the adapter cannot see it leave (S4). |
| IMA DAI (SS) | yes | started, quartiles, complete, skipped, stopped, ads-loaded, cue points | No impression, no error, no pause/resume, no click, no progress event. Duration -1 until the first DAI progress. Main element, so the content playhead includes the ads. |
| MediaTailor (MT) | yes | impression (before started), started, quartiles, complete, skipped, paused, resumed, stopped, ads-loaded | No error, click or progress. Break start and end only toggle the `ad-active` attribute. Main element. |

\* only when the interstitial has a `clickThroughUrl`.

## 5. Core upgrade risks (^1.1.0 → 1.1.1)

`package.json` already points at `file:../core-updated-sdk-ad-events/fastpix-video-data-core-1.1.1.tgz` (uncommitted). That must become `^1.1.1` from npm before release, and `dist/` must be rebuilt because the core is bundled.

| 1.1.1 change | Where this SDK may conflict |
|---|---|
| Element `play`, `playing`, `waiting`, `pause`, `ended`, `seeked` hidden inside an open break (core 493-496, 203) | **High.** A break that stays open after the ads end (G2: CS, SS, MT) hides real content rows and the viewer's pauses until the hard watchdog closes it. A break that closes late on IS (`ad-break-ended` fires after `ad-content-resume-requested` and `ad-stopped`) could hide the content's resuming `playing`. Check that the row appears after `adBreakEnd` (spec 12.3, last row). |
| One `loadstart` per view (core 521-532) | **None.** The SDK never forwards `loadstart` (IX:13-23), so there are no `loadStart` rows at all. That is an existing gap against spec 2.4, not new. |
| Paused time counts the viewer's pauses only (core 866-901) | **Medium.** CS calls `video.pause()` right after `ad-started`; this is hidden only if the break opened first, which the adapter's order (AT:218-221 before the pause) does guarantee. In IS separate-element mode, whether Shaka pauses the main element before or after `ad-started` needs QA. A viewer's pause on a separate-element ad is invisible to the core until S6 sends `adpause`, and the core has no `adpause` listener (spec C1), so wall-clock ad time keeps running. `adprogress` (S5) makes ad playing time independent of this. |
| Preroll ordering: hls.js holds events until the first `play`; there is no core-side holding for other players | **Medium.** With autoplay, or when IS starts a preroll at load, `adbreakstart`/`adplay` can precede `viewBegin`/`play`. The idle watchdog can then close a preroll the viewer has not reached. Needs S8 in the adapter. |
| Postroll `ended` suppression exists for hls.js only (core `src/index.ts:102, 529`) | **Medium.** On Shaka the content `ended` (and its `pause`) go out before the postroll's `adBreakStart`. That violates spec 5 ("`ended` comes after a postroll"). Fixing it needs an adapter-side hold or a core hook; see Q6. |
| A collector `adplay` with the same asset id counts as a resume (core 1409-1439) | **High with G1.** The duplicate CS `ad-started` turns into a resume `adPlay` row. And when asset ids are empty (G3), every ad after the first may read as a resume or merge into one attempt. |

## 6. Batches (updated with the decisions in section 7)

Each batch is tested with a Node harness per spec 12.1 (`test/ad-adapter.test.mjs`): the real `loadShakaPlayer` and core, driven by a fake Shaka `player` and ad manager that raise Shaka 5.x events. Asserts: the row order (spec 4), the counter identity (6.6) on every `adBreakEnd`, and no query string on `view_ad_asset_url`. Each batch then gets a manual run on the ad QA page (Shaka 5.3.7).

**Order:** 0, A, C, D, E, F, G, H. **B waits** for the core's `adpause` listener (spec C1). H waits for the core's `fetchPostrollPending()`.

| Batch | Files / functions | Before → after | Test |
|---|---|---|---|
| **0 harness + QA page** | `test/ad-adapter.test.mjs` (new), `test/ads.html` (new: Shaka 5.3.7, IMA sample tags, an HLS stream with interstitials), an `npm test` script | No ad tests → the scenarios in spec 12.3 run in Node. Scenarios that later batches fix are marked `todo` and are switched on by the batch that fixes them. | `npm test` is green on the current code, with the known gaps listed as todo |
| **A correctness** (S1, S2, G1, G2, G3, G5, G6, Q9 guard) | AT `handlers[skipped]` 336; `handlers[started]` 199-274; new `handlers[ad-stopped]`; `handlers[error]` 346; a new `assetIdFor(ad, breakId)` helper; IX:454 SDK version; a Shaka version guard in `attachAdTracking` | Skip → `adskipped {break_id, asset_id}`. Index → `pos - 1`. One `adplay` per CS ad. A synthetic asset id when `getAdId()` is empty. The break closes on the right `ad-stopped`. Errors carry the asset, `fatal`, and their own break when none is open. The SDK version is read from `package.json` at build time. On Shaka < 5, interstitial ads send no rows (IMA stays on). | Harness: 4.4; skip before the first frame; 4.2 pod of two (indexes 0/1, attempts 2); 4.5; request fails with no break; CS preroll followed by content rows (`playing` after `adBreakEnd`, the content `pause` visible); a 4.x version gets no IS rows. QA: IMA "Single Skippable Inline", VMAP pod. |
| **B impression, pause/resume** (S3, S6, G4). **Blocked on core C1.** | AT `handlers[impression]` 319; new `ad-paused`, `ad-resumed`, `ad-playing` handlers; a `playing` listener on `getInterstitialPlayer().getMediaElement()`; `isUsingAnotherMediaElement()` gating | IS impressions are derived, not forwarded (Q7). IS separate-element uses the ad element's `playing` (Q3). MT impression is sent after `adplay`. SS impression comes from the first progress advance. Pause/resume on CS and IS separate-element give `adPause`, `adPlay`, `adPlaying` with one attempt. Same-element mode is left to the core. | Harness: 4.3 (one impression, two `adPlaying`, two `adPlay`, attempts 1). QA: pause during an IMA ad and during an interstitial in both element modes. |
| **C progress, quartiles** (S5) | AT: new `ad-progress` handler (CS `getAdData()`); a 250 ms poller on `getCurrentAd()` for IS/SS/MT (Q5) using `duration - remaining` and skipping -1, started on `adplay` and stopped at the ad's end; `adDurationResolved` kept | No quartiles → `adprogress` drives quartiles, ad playing time and cut-short detection on every path | Harness: progress ticks give `adFirstQuartile`/`adMidpoint`/`adThirdQuartile` once each; a seek across 50% fires nothing. QA: every path shows the three quartile rows. |
| **D request/response** (S4, Q2 option d) | AT `handlers[loaded]` 386; CS `ad-error` for empty VAST | On `ads-loaded`: `adrequest {break_id, request_id, viewer_timestamp: now − loadTime}`, then `adresponse {break_id, request_id, response_count}`. Empty VAST gives `adresponse` count 0. `requestClientSideAds` is not wrapped. IS sends no pair (no decision call). The core honours a payload `viewer_timestamp` (core `index.ts:789-792`: the payload is spread after the core's own stamp). | Harness: 4.7 no fill (attempts 0, reason `no_fill`); 4.2 request precedes response with the same request id; the `adRequest` row's timestamp is `loadTime` earlier. QA: an empty-VAST tag. |
| **E hooks** (S9, Q4) | IX `loadShakaPlayer` 446-448: add `fetchMediaTime` and `fetchAdBreakOpen`, and patch `fetchPlayheadTime` and `fetchStateData`. AT exports the break state (`isBreakOpen()`, the saved content position). DAI: keep `imaStreamManager` from `ima-stream-manager-loaded`. | Ad stalls become `adBuffering`. The watchdog defers to the engine. The playhead stays on content in IS same-element mode and on DAI (`contentTimeForStreamTime`). `player_is_paused` follows the ad element. MT keeps stream time (known limit). | Harness: 4.6 (one stall after the first frame, nothing for the startup wait); 35 s idle with `fetchAdBreakOpen` true does not close. QA: throttle during an interstitial. Content metrics unchanged. |
| **F preroll order** (S8) | AT: a `heldAdEvents` queue for `adbreakstart`, `adrequest`, `adresponse`, `adplay` until the first content `play`, released after the tracker's own `play` (as in `HlsMonitoring` `HELD_UNTIL_PLAY`) | Preroll rows may precede `viewBegin` → `viewBegin`, `play`, `adBreakStart` … | Harness: ad events before `play` come out after it, in order. QA: autoplay with an IMA preroll and with an HLS preroll interstitial. |
| **G click** (S10, Q8) | AT: new `ad-clicked` handler | `adClick` rows; `view_ad_click_count` once per ad. `view_ad_click_url` is sent only if the IMA `Ad` object has a public click-through getter. The IMA HTML5 `google.ima.Ad` API documents none, so it is expected to be omitted; confirm at batch G. | Harness: two clicks give two rows, count 1, attempts unchanged. QA: click the IMA "Learn more". |
| **H postroll `ended`** (Q6). **Blocked on the core's `fetchPostrollPending()`.** | IX `loadShakaPlayer`: pass `fetchPostrollPending`, true while a postroll cue (offset -1, or at or past the content end) is scheduled and not yet played, from `ad-cue-points-changed` and the break's start/end | The content `pause`/`ended` before the postroll → one `ended`, after `adBreakEnd` (spec 5) | Harness: content end with a scheduled postroll gives `adBreakStart` … `adBreakEnd`, `ended`. QA: an IMA VMAP postroll and an HLS postroll interstitial. |

Out of batch scope, listed only: G7 `destroy()` leak, the `loadstart` forwarding gap, and moving `test/index.html` to Shaka 5.x.

## 7. Decisions (2026-12-10)

| # | Question | Decision |
|---|---|---|
| Q1 | Should batch A take the extra correctness fixes? | **Yes.** A includes G1, G2, G3, G5, and also G6. |
| Q2 | How is the CS ad request reported? | **(d):** on `ads-loaded`, dispatch `adrequest` dated `now − loadTime`, then `adresponse`. Empty VAST is `adresponse` count 0. Do not wrap `requestClientSideAds`. Fallback (a) is not needed: the core honours a payload `viewer_timestamp`. |
| Q3 | Is the ad element's `playing` the first frame on IS separate-element? | **Yes.** |
| Q4 | What playhead do SS and MT report? | DAI uses `contentTimeForStreamTime`. MT keeps the stream time (known limit). |
| Q5 | Is polled progress acceptable on IS/SS/MT? | **Yes, every 250 ms.** |
| Q6 | How is postroll `ended` ordering fixed? | The core adds `fetchPostrollPending()`; this SDK implements it in **batch H**. |
| Q7 | Are IS impressions derived rather than forwarded? | **Yes.** |
| Q8 | Is `view_ad_click_url` taken from the raw IMA ad? | Only if the IMA ad object has a public click-through getter; otherwise omit it. |
| Q9 | Is Shaka 4.x dropped? | **Yes.** On Shaka < 5 (from `shaka.Player.version`), no interstitial ad rows are sent; IMA stays on. The guard is part of batch A. |

Also decided: **batch B waits for the core `adpause` listener (spec C1).**

## 8. Core issues and spec notes found during implementation (2026-12-11)

These were found while building and testing batches A–G and B1 against core 1.1.1 (the published npm build). Per CLAUDE.md, the SDK does not work around them; each one is proposed for the core repo (`core-updated-sdk-ad-events`). Core line numbers are from `src/MonitorMetrics/index.ts` unless another file is named.

### 8.1 Core issues

| # | Issue | Evidence | Impact on Shaka | Proposal |
|---|---|---|---|---|
| K1 | **`adimpression` does not arm the stall detector.** It is armed only by the element's `playing` (`PlaybackPulseHandler.ts:63` `handlePlaying`, registered at line 84 on `playing` alone). | Harness test "IMA: a stall after the first frame is adBuffering, the startup wait is not (spec 4.6)", kept as `todo`. | An ad that renders outside the content element (IMA client-side) never gets `adBuffering`/`adBuffered`, so `view_ad_rebuffer_count` stays 0 however long it stalls. | Arm the detector from `recordAdImpression` too (line 1517), including the resume `adplaying`, and disarm it on the collector `adpause` once C1 exists. |
| K2 | **Quartile dedupe works in one direction only.** A collector-dispatched quartile is recorded only "so an engine report of the same threshold is suppressed"; its row is already on its way (lines 1724-1748). | Code read; no Shaka test, because this SDK sends `adprogress` only, never Shaka's quartile events. | None today. A collector that sends both `adprogress` and native quartiles, with progress first, gets two rows for the same quartile. | Drop the collector's quartile row when `adQuartilesFired` already has it, or document "send one or the other, never both" in spec section 3. |
| K3 | **Up to one tick (~250 ms) of ad playing time is counted twice, once per view.** Until a view's first `adprogress` the core credits the wall clock; the first progress then credits its position from zero as well (`WallClockTimeTracker` / `adprogress` listener). | Test "IS ad playing time is the ad's own position moving (spec 6.12)": an 8 s ad reports 8000-8250 ms; the assertion allows the excess. | `view_ad_playing_time` slightly high on the first ad of every view. | When the first `adprogress` arrives, credit from the position, not from zero, or stop the wall-clock credit at `adplay`. |
| K4 | **`prerollRequested` ignores a payload `viewer_timestamp`.** It stamps `view_preroll_request_time` with `now()` (lines 1606-1609). | Code read during batch D. | For IMA the preroll cue points arrive after the ad response, so `view_preroll_request_time` is the response time, not the request time. `adrequest` is backdated correctly (it does honour `viewer_timestamp`). | Use `payload.viewer_timestamp ?? now()`, as `adrequest` does. |
| K5 | **An `adbreakend` sent before `viewBegin` produces no row.** The break is never settled. | Found in batch F. With the batch F hold removed, an IMA request failure before the viewer plays gives `playerReady, adBreakStart, adError` and nothing else. The same result on the pre-F code. | Would have lost every IMA failure or empty VAST at page load. Batch F avoids it by holding the whole wrapped break until the content `play` (section 8.2, N2). | Either accept and settle a break before `viewBegin`, or state in spec section 9 that no ad row may precede `viewBegin`, so collectors must hold all of them. |

Also open from before: **C1** (a listener for a collector-dispatched `adpause`) blocks batch B2, and **`fetchPostrollPending()`** blocks batch H.

### 8.2 Spec notes (proposed updates to `AD_EVENTS_SPEC.md`)

| # | Section | Note |
|---|---|---|
| N1 | 4.9, 9 (preroll ordering) | **An IMA preroll can render before any content `play`.** Shaka starts IMA's ads manager as soon as the response loads. The SDK releases held preroll events on the ad's first proof of rendering (`adimpression`, `adended`, `adskipped`), so the view starts with preroll rows ahead of `viewBegin`. The spec should say that this is allowed, or say how the core should begin a view without a content `play`. (The core starts a view only on `play`.) |
| N2 | 4.9, hls.js reference | **Shaka differs from the hls.js path on what releases held events.** On hls.js any other ad event releases them (`HlsMonitoring` `HELD_UNTIL_PLAY`). On Shaka an `aderror` or `adbreakend` before play stays held with the break, because releasing it loses the `adBreakEnd` row (K5) and failures at load are common with IMA. Proposed for every collector, hls.js included. |
| N3 | 11.2 S4 | **IMA gives no response count on success.** `adresponse` carries `view_ad_response_count` only for an empty VAST (0). The core uses the count only for no-fill, so this loses nothing, but S4 reads as if the count were always available. `view_ad_tag_url` is not sent either: the request is made by the integrator (`requestClientSideAds`), which the SDK does not wrap (Q2). |
| N4 | 11.1 V11, 11.2 S10 | **There is no `getClickThroughUrl()` in IMA's public API.** V11 says to read `ad.getClickThroughUrl()`. In the current `ima3.js` the URL is read only by a private, minified function, and no Shaka ad class exposes it (only `hasCustomClick()`). Both rows should say "omit `view_ad_click_url` unless a public getter exists" (Q8). |
| N5 | 11.2 S3 | **"Keep the gate" drops impressions on Shaka 5.x.** Interstitials and MediaTailor raise `ad-impression` before `ad-started`. Batch B1 derives them instead: the ad element's `playing` for an interstitial in its own element, MediaTailor's own impression sent after `adplay`, the first position past zero for DAI. S3 should describe that. |
| N6 | 2.2, 11.2 S9 | **MediaTailor's playhead is stream time.** Ads are stitched in and MediaTailor offers no conversion, so `player_playhead_time` includes ad time on that path (Q4). DAI converts with `contentTimeForStreamTime`. Record it as a known limit. |
