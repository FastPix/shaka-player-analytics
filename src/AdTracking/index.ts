import type {
  AdTrackingHandle,
  CoreInterface,
  ShakaAd,
  VideoPlayer,
} from "../DataTypes/index";
import { followAssetLists, type AssetList } from "./assetLists";

// Shaka's ad event names are plain strings and have been byte-identical since
// 4.9. The constants naming them are not: they lived on shaka.ads.AdManager
// until 4.11 added shaka.ads.Utils, so reading either off the namespace ties
// the adapter to a version range. The strings do not, and an event Shaka never
// fires simply never arrives.
const AD_EVENTS = {
  started: "ad-started",
  impression: "ad-impression",
  complete: "ad-complete",
  skipped: "ad-skipped",
  stopped: "ad-stopped",
  error: "ad-error",
  allCompleted: "all-ads-completed",
  loaded: "ads-loaded",
  // IMA client-side only, synchronously after its ads-loaded.
  imaManagerLoaded: "ima-ad-manager-loaded",
  // IMA DAI only, once its stream manager exists.
  imaStreamManagerLoaded: "ima-stream-manager-loaded",
  cuepoints: "ad-cue-points-changed",
  breakEnded: "ad-break-ended",
  contentResume: "ad-content-resume-requested",
  // Interstitials: the ad element's first play, just before its playing.
  playing: "ad-playing",

  // IMA client-side only. The other paths are polled (see startProgress).
  progress: "ad-progress",

  // IMA client-side raises it on IMA CLICK only (not VIDEO_CLICKED or
  // VIDEO_ICON_CLICKED, spec 9.11); interstitials only when the ad has a
  // click-through URL.
  clicked: "ad-clicked",

  // The viewer, or the page, paused or resumed the ad.
  paused: "ad-paused",
  resumed: "ad-resumed",

  // A quarter of the way in, so the ad's media has certainly loaded. Shaka
  // reports an interstitial's duration as -1 until then, and never sends
  // ad-duration-changed for this path, so this is the point at which the real
  // length can be read.
  firstQuartile: "ad-first-quartile",
} as const;

// IMA reports a preroll as offset 0 and a postroll as a negative offset, which
// is a sentinel rather than a position - a postroll is not at second minus one.
//
// Shaka's DASH interstitial parser hardcodes pre and post to false, so a DASH
// postroll arrives with a real positive offset and no flag to distinguish it
// from a midroll. Comparing against the content duration is the only thing left
// that can tell them apart, and a break starting at or past the end of the
// content is a postroll whatever the manifest called it.
function describeBreakPosition(
  timeOffset?: number,
  contentDuration?: number,
): string {
  if (timeOffset === undefined || timeOffset === 0) {
    return "preroll";
  }

  if (timeOffset < 0) {
    return "postroll";
  }

  // Scaled to the content rather than a fixed margin. A break is placed at the
  // end by intent, not by frame accuracy - a postroll on a three minute asset
  // is commonly signalled a few seconds short of the last frame, and a one
  // second window called that a midroll. Two percent puts the boundary at about
  // four seconds here and twelve on a ten minute asset, with a one second floor
  // so a very short clip does not treat its whole tail as a postroll.
  //
  // Absent or non-finite duration falls through to midroll rather than guessing,
  // which is the case for every live stream.
  if (typeof contentDuration === "number" && Number.isFinite(contentDuration)) {
    const tailStart = contentDuration - Math.max(1, contentDuration * 0.02);

    if (timeOffset >= tailStart) {
      return "postroll";
    }
  }

  return "midroll";
}

// Only a real, non-negative offset belongs on the content timeline. The
// postroll sentinel is dropped rather than reported as a negative time.
function describeTimeOffset(
  instance: CoreInterface,
  timeOffset?: number,
): number | undefined {
  if (timeOffset === undefined || timeOffset < 0) {
    return undefined;
  }

  return instance.utilityMethods.convertSecToMs(timeOffset);
}

// Shaka's AbstractAd returns "" rather than null for metadata an ad type does
// not carry, and every ad inherits those defaults unless its own class
// overrides them. Passed through as-is they would send empty strings for
// fields that are simply not knowable, which reads downstream as "measured and
// blank" rather than "not reported".
function orAbsent(value?: string | null): string | undefined {
  return value || undefined;
}

// Number.isFinite carries the weight here rather than the comparison. A bare
// `seconds <= 0` would let NaN through - NaN <= 0 is false - and report a
// duration of NaN milliseconds. It also rejects Infinity, which a live
// presentation reports for duration and which the comparison would accept.
function toMilliseconds(
  instance: CoreInterface,
  seconds?: number,
): number | undefined {
  if (seconds === undefined || !Number.isFinite(seconds) || seconds <= 0) {
    return undefined;
  }

  return instance.utilityMethods.convertSecToMs(seconds);
}

// Every handler runs inside this. A shape the adapter did not anticipate costs
// the ad fields for that event and nothing else - content metrics, and the rest
// of the ad break, carry on.
function guard(handler: (event: any) => void): EventListener {
  return (event: any) => {
    try {
      handler(event);
    } catch {
      // Deliberately silent. An ad payload the adapter cannot read is not worth
      // interrupting playback monitoring over.
    }
  };
}

// The major version from Shaka's version string ("v5.3.7", "v5.3.7-debug").
function shakaMajorVersion(version?: string): number | undefined {
  const match = /^v?(\d+)\./.exec(version ?? "");
  return match ? Number(match[1]) : undefined;
}

// Zero-based position within the pod. Shaka counts from one.
function zeroBasedIndex(ad: ShakaAd): number | undefined {
  const position = ad.getPositionInSequence?.();
  return typeof position === "number" && position >= 1
    ? position - 1
    : undefined;
}

// How often the ad position is read on the paths that do not report it.
// The core treats ticks more than 1.5 s of ad time apart as a seek.
const PROGRESS_INTERVAL_MS = 250;

// IMA's error codes for a response with no ads in it: an empty VAST, and no
// ads left after following the wrappers. Both are no fill, not a failure.
const IMA_NO_ADS_ERROR_CODES = new Set([1009, 303]);

// The break id a preroll gets (see ad-started): IMA reports pod 0 at 0.
const PREROLL_BREAK_ID = "pod-0-at-0";

// Shaka starts a preroll from the content's own first playing. If the content
// is still going this many seconds later, no preroll is coming.
const PREROLL_WAIT_SECONDS = 1;

// What the content element raises while an ad plays somewhere else: Shaka
// pausing the content, or the end of a seek that landed in the break. The core
// would read them as the ad's own (an impression, a viewer's pause).
const CONTENT_EVENTS_HIDDEN_BY_AD = new Set([
  "play",
  "playing",
  "pause",
  "waiting",
]);

// IMA raises CONTENT_PAUSE_REQUESTED ahead of STARTED for the first ad of a
// break, and Shaka turns both into ad-started. These are IMA's own type names.
const IMA_CONTENT_PAUSE_REQUESTED = "contentPauseRequested";

// A postroll's offset is -1, a sentinel rather than a position, and
// interpolating it produced identifiers reading "at--1". Named instead, so the
// identifier says where the break sat rather than restating a value that means
// "not on the timeline".
function breakIdFor(podIndex: number, timeOffset: number): string {
  return timeOffset < 0
    ? `pod-${podIndex}-postroll`
    : `pod-${podIndex}-at-${timeOffset}`;
}

export function attachAdTracking(
  player: VideoPlayer,
  instance: CoreInterface,
  shakaNamespace?: any,
): AdTrackingHandle {
  const adManager = player.getAdManager?.();

  // Ads are opt-in: nothing arrives unless the integrator started one of
  // Shaka's ad managers themselves. An absent manager is the ordinary case,
  // not a failure.
  if (!adManager?.addEventListener) {
    return {
      detach: () => {},
      contentPlayed: () => {},
      holdContentEvent: () => false,
      isBreakOpen: () => undefined,
      contentPlayhead: () => undefined,
      mediaTime: () => undefined,
      adPaused: () => undefined,
    };
  }

  // Shaka exposes a pod index and a position within it, but no stable break
  // identifier. The pair below is constant for the life of a break and unique
  // against every other break in the view, which is what the identifier is for.
  //
  // The time offset is doing most of the work. Only the two IMA ad types
  // override getPodIndex - interstitials and MediaTailor inherit AbstractAd's
  // hardcoded 0 - so on those paths the offset is the only thing telling one
  // break from another. Two breaks cannot share a start time, so it holds.
  let openBreakId: string | undefined;
  let openBreakDuration: number | undefined;

  // Armed when an ad starts and disarmed when it ends or fails, so only an
  // impression raised while an ad is actually on screen is forwarded.
  let impressionPending = false;

  // Where Shaka gives no usable impression, it is derived (G4, Q3, Q7). The
  // core counts one per attempt, so a second signal for the same ad is
  // harmless.
  //
  // MediaTailor raises ad-impression immediately before ad-started (once the
  // element is playing), so it is remembered for the ad-started that follows.
  // IMA client-side raises its IMPRESSION just before STARTED in the same way.
  // Interstitials raise theirs before the media loads; that one is discarded
  // at the same point.
  let impressionBeforeStart = false;
  // IMA DAI raises no impression. Its ad's position stays unknown until
  // DAI's first progress report, so the first position past zero is the
  // first frame.
  let impressionOnProgress = false;
  // An interstitial: the playing of the element it is in. That includes the
  // content element: Shaka detaches the content player for the ad, so the
  // element events this SDK forwards stop until the content is back. Shaka
  // raises ad-started before it attaches the ad player to the element, so the
  // element is only looked up on ad-playing.
  let impressionOnAdElement = false;
  let adElementWatch:
    | { element: HTMLMediaElement; listener: EventListener }
    | undefined;

  // Between an ad-paused that was passed on and its ad-resumed.
  let adIsPaused = false;

  // Kept so the ad's duration can be re-read once its media has loaded, and
  // so the events that carry no ad (quartiles, complete, skip, error, stop)
  // can be attributed. Shaka's own getCurrentAd() is no substitute: it is
  // cleared before ad-stopped is dispatched.
  let currentAd: ShakaAd | undefined;
  let currentAssetId: string | undefined;
  let currentAssetIndex: number | undefined;

  // IMA client-side raises no break-end event of its own, and only stops when
  // the whole break is over, so its breaks close on ad-stopped.
  let breakIsIma = false;

  // Only IMA client-side reports the ad's position (ad-progress). For
  // interstitials, DAI and MediaTailor it is read off the ad every
  // PROGRESS_INTERVAL_MS while the ad is current.
  let progressTimer: ReturnType<typeof setInterval> | undefined;
  let lastProgressPosition: number | undefined;

  // Breaks opened only to hold an error that arrived with none open.
  let errorBreakCount = 0;

  // The content position when the open break started, in seconds. An
  // interstitial played in the content element moves that element's clock to
  // the ad's own, and the core's playhead must stay on content (spec 2.2).
  let contentPositionAtBreak: number | undefined;

  // IMA DAI stitches ads into the stream, so the element's time is stream
  // time. Its stream manager converts that back to content time (Q4).
  // MediaTailor has no equivalent and keeps stream time.
  let imaStreamManager: any;

  // IMA ad requests. ads-loaded carries only the load time; the request and
  // response rows go out on the ima-ad-manager-loaded that follows it, which
  // only IMA client-side raises and which carries the schedule.
  let requestCount = 0;
  let pendingLoadTime: number | undefined;

  function nextRequestId(): string {
    return `ima-request-${++requestCount}`;
  }

  // Spec 4.9: no preroll row may precede the content's first play. Shaka can
  // open an interstitial preroll, or answer (or fail) an IMA request, before
  // the viewer presses play, so the opening events of a break are held here
  // until the SDK has dispatched that play (contentPlayed, called from
  // src/index.ts after the core's own play listener). Once something is held,
  // everything after it queues behind it, so order is kept.
  //
  // Only proof that an ad is on screen releases the queue early: Shaka starts
  // IMA's ads manager as soon as the response loads, so an IMA preroll can
  // render before any content play, and holding its rows until then would
  // misdate the whole ad. Unlike the core's hls.js path (HlsMonitoring
  // HELD_UNTIL_PLAY), an error or break end does not release it: a request
  // that fails at load is common here, and released before the view began its
  // adBreakEnd row is lost.
  const HELD_UNTIL_PLAY = new Set([
    "adbreakstart",
    "adrequest",
    "adresponse",
    "adplay",
  ]);
  const RELEASES_HELD = new Set(["adimpression", "adended", "adskipped"]);
  const contentElement = player.getMediaElement?.();
  let viewerHasPlayed =
    contentElement?.paused === false ||
    (contentElement?.played?.length ?? 0) > 0;
  const heldAdEvents: Array<[string, any]> = [];

  function releaseHeldAdEvents() {
    while (heldAdEvents.length > 0) {
      const [name, payload] = heldAdEvents.shift() as [string, any];
      player.fp.dispatch(name, payload);
    }
  }

  function send(name: string, payload: any) {
    if (
      !viewerHasPlayed &&
      !RELEASES_HELD.has(name) &&
      (heldAdEvents.length > 0 || HELD_UNTIL_PLAY.has(name))
    ) {
      heldAdEvents.push([name, payload]);
      return;
    }

    releaseHeldAdEvents();
    player.fp.dispatch(name, payload);
  }

  // Shaka starts a preroll only once the content element has played, so the
  // content's waiting and playing arrive before ad-started. Spec 4.1 has no
  // content rows there, and the content has not started for the viewer. While a
  // preroll is due they are held: dropped if it starts (the core hides them
  // inside a break), sent with their own times if it does not.
  // Not for IMA, which starts its preroll by itself; content that plays ahead
  // of it has really played.
  let prerollDue = false;
  let scheduleIsIma = false;
  let contentHasStarted = viewerHasPlayed;
  let firstFrameReported = viewerHasPlayed;
  let heldSincePosition = 0;
  const heldContentEvents: Array<{ name: string; at: number }> = [];

  function releaseContentEvents(asOfNow = false) {
    heldContentEvents.splice(0).forEach(({ name, at }) => {
      if (name === "playing") {
        contentHasStarted = true;
        firstFrameReported = true;
      }
      player.fp.dispatch(name, asOfNow ? {} : { viewer_timestamp: at });
    });
  }

  function dropContentEvents() {
    contentHasStarted = true;
    heldContentEvents.length = 0;
  }

  // True when the event must not be dispatched now.
  function holdContentEvent(name: string): boolean {
    if (
      CONTENT_EVENTS_HIDDEN_BY_AD.has(name) &&
      openBreakId !== undefined &&
      adOutsideContentPlayer()
    ) {
      return true;
    }

    if (contentHasStarted) {
      return false;
    }

    const position = player.getMediaElement?.()?.currentTime ?? 0;
    const playingHeld = heldContentEvents.some((e) => e.name === "playing");

    if (name === "waiting" || name === "playing") {
      if (!prerollDue || legacyShaka) {
        contentHasStarted = name === "playing";
        firstFrameReported = firstFrameReported || contentHasStarted;
        return false;
      }
      if (!playingHeld) {
        heldSincePosition = position;
      }
      heldContentEvents.push({ name, at: instance.utilityMethods.now() });
      return true;
    }

    // The viewer acted, or the content is simply playing on.
    if (
      name === "pause" ||
      name === "ended" ||
      (playingHeld && name === "seeking") ||
      (playingHeld &&
        name === "timeupdate" &&
        position - heldSincePosition >= PREROLL_WAIT_SECONDS)
    ) {
      releaseContentEvents();
    }
    return false;
  }

  // Shaka 4.x interstitials cannot be reported correctly: no impression, no
  // break end, an empty ad id and every break at offset 0. They send nothing;
  // IMA keeps working. Set by an interstitial's ad-started and kept until an ad
  // of another kind starts, because 4.x raises the last ad's ad-complete after
  // its ad-stopped.
  const legacyShaka = (shakaMajorVersion(player.constructor?.version) ?? 5) < 5;
  let ignoringInterstitial = false;

  // False without the namespace, so those paths derive no impression.
  function isAdOfClass(ad: ShakaAd, className: string): boolean {
    const AdClass = shakaNamespace?.ads?.[className];
    return typeof AdClass === "function" && ad instanceof AdClass;
  }

  function stopWatchingAdElement() {
    adElementWatch?.element.removeEventListener(
      "playing",
      adElementWatch.listener,
    );
    adElementWatch = undefined;
  }

  // The ad is over or rendered, so nothing later is its impression.
  function disarmImpression() {
    adIsPaused = false;
    impressionPending = false;
    impressionOnProgress = false;
    impressionOnAdElement = false;
    stopWatchingAdElement();
  }

  function sendImpression() {
    if (!impressionPending) {
      return;
    }

    disarmImpression();
    send("adimpression", {});
    reportFirstFrame();
  }

  // view_time_to_first_frame stops at the first frame of anything, an ad
  // included (spec 2.4). The core takes it from a playing, and an ad outside
  // the attached content player raises none it can see. Inside a break the
  // playing makes no row.
  //
  // Not for IMA client-side: the playing also arms the core's stall detector,
  // and until the core handles adpause (spec C1) a paused IMA ad would then
  // read as a stall.
  function reportFirstFrame() {
    if (viewerHasPlayed && !firstFrameReported && !breakIsIma) {
      firstFrameReported = true;
      player.fp.dispatch("playing", {});
    }
  }

  // Armed after the ad's adplay, by path.
  function armDerivedImpression(ad: ShakaAd, event: any, raised: boolean) {
    const fromIma = event?.sdkAdObject !== undefined;

    if (fromIma || isAdOfClass(ad, "MediaTailorAd")) {
      // Raised before ad-started: by IMA as a rule, by MediaTailor when the
      // element was already playing. One raised after it is forwarded by the
      // ad-impression handler.
      if (raised) {
        sendImpression();
      }
      return;
    }

    if (isAdOfClass(ad, "ServerSideAd")) {
      impressionOnProgress = true;
      return;
    }

    impressionOnAdElement = isInterstitialAd(ad, event);
  }

  // Calls back on the next playing of the element the interstitial is in.
  // False when there is no such element.
  function onAdElementPlaying(callback: () => void): boolean {
    stopWatchingAdElement();
    const element = adManager?.getInterstitialPlayer?.()?.getMediaElement?.();
    if (!element) {
      return false;
    }

    const listener = () => {
      stopWatchingAdElement();
      callback();
    };
    element.addEventListener("playing", listener);
    adElementWatch = { element, listener };
    return true;
  }

  function watchAdElement() {
    if (impressionOnAdElement) {
      onAdElementPlaying(sendImpression);
    }
  }

  // Without the namespace the ad classes cannot be told apart, so on 4.x
  // anything that is not IMA client-side is treated as an interstitial.
  function isInterstitialAd(ad: ShakaAd, event: any): boolean {
    const InterstitialAd = shakaNamespace?.ads?.InterstitialAd;
    return typeof InterstitialAd === "function"
      ? ad instanceof InterstitialAd
      : event?.sdkAdObject === undefined;
  }

  // Every handler except ad-started and ad-error, which decide for themselves.
  function unlessIgnoring(handler: (event: any) => void) {
    return (event: any) => {
      if (!ignoringInterstitial) {
        handler(event);
      }
    };
  }

  // adprogress is the one quartile source. The core fires each quartile once
  // per attempt from it and ignores seeks; Shaka's own quartile events are not
  // forwarded, because a collector-dispatched quartile always makes a row and
  // the two sources would report the same threshold twice.
  //
  // A position equal to the last one is not sent. A stalled or paused ad
  // reports the same position on every read, and resending it would keep the
  // core's idle watchdog awake for an ad that is not moving.
  function sendProgress(position?: number, duration?: number) {
    if (
      typeof position !== "number" ||
      typeof duration !== "number" ||
      !Number.isFinite(position) ||
      !Number.isFinite(duration) ||
      position < 0 ||
      duration <= 0
    ) {
      return;
    }

    const clamped = Math.min(position, duration);

    if (clamped === lastProgressPosition) {
      return;
    }

    lastProgressPosition = clamped;
    if (impressionOnProgress && clamped > 0) {
      sendImpression();
    }
    // While a break's opening is held this waits behind it without releasing
    // it: the poller also samples an interstitial that has not started.
    send("adprogress", { position: clamped, duration });
  }

  // Shaka returns -1 for both until the ad's media is ready (DAI: until its
  // first progress report), which sendProgress rejects.
  function pollProgress() {
    try {
      const duration = currentAd?.getDuration?.();
      const remaining = currentAd?.getRemainingTime?.();

      if (typeof duration === "number" && typeof remaining === "number") {
        sendProgress(
          remaining < 0 ? undefined : duration - remaining,
          duration,
        );
      }
    } catch {
      // An ad that cannot be read this tick may be readable the next.
    }
  }

  function startProgress() {
    stopProgress();
    progressTimer = setInterval(pollProgress, PROGRESS_INTERVAL_MS);
  }

  // A last read before the ad's terminal row, so the core judges played-out
  // versus cut short on where the ad actually stopped, not up to a tick before.
  function stopProgress(finalRead = false) {
    if (progressTimer === undefined) {
      return;
    }

    if (finalRead) {
      pollProgress();
    }

    clearInterval(progressTimer);
    progressTimer = undefined;
  }

  // The content element's position on the content timeline, in seconds.
  function contentTimeNow(): number | undefined {
    const streamTime = player.getMediaElement?.()?.currentTime;

    if (typeof streamTime !== "number" || !Number.isFinite(streamTime)) {
      return undefined;
    }

    const contentTime =
      imaStreamManager?.contentTimeForStreamTime?.(streamTime);
    return typeof contentTime === "number" && Number.isFinite(contentTime)
      ? contentTime
      : streamTime;
  }

  // The ad on screen, if the content player cannot see it. IMA client-side and
  // most interstitials have their own element. For an interstitial in the
  // content element, Shaka detaches the content player while the ad plays.
  function adOutsideContentPlayer(): ShakaAd | undefined {
    const ad = adManager?.getCurrentAd?.() ?? undefined;
    return ad?.isUsingAnotherMediaElement?.() || !player.getMediaElement?.()
      ? ad
      : undefined;
  }

  function closeOpenBreak() {
    stopProgress();

    if (openBreakId === undefined) {
      return;
    }

    send("adbreakend", {
      view_ad_duration: openBreakDuration,
    });
    openBreakId = undefined;
    openBreakDuration = undefined;
    // The break is over, so nothing that renders afterwards is one of its ads.
    disarmImpression();
    currentAd = undefined;
    currentAssetId = undefined;
    currentAssetIndex = undefined;
    breakIsIma = false;
    contentPositionAtBreak = undefined;
    rowsAfterBreak.splice(0).forEach(([name, payload]) => send(name, payload));
  }

  // An asset list is fetched ahead of its break, which can be while an earlier
  // break is still open. Its rows name their own break, and the core would
  // carry that onto the open break's rows, so they wait for it to close.
  const rowsAfterBreak: Array<[string, any]> = [];

  // The playhead of a list's request and response. When its break is opening
  // now (open, or the content is at or past it, as after a seek past it), that
  // is the break's own time, like the hls.js path (HlsMonitoring
  // requestPlayheadOf). A list fetched ahead of its break keeps the live read.
  function listPlayhead(list: AssetList, breakId: string) {
    const breakTime = list.timeOffset;
    if (typeof breakTime !== "number" || !(breakTime > 0)) {
      return {};
    }
    const contentTime = contentTimeNow();
    const opening =
      openBreakId === breakId ||
      (typeof contentTime === "number" && contentTime >= breakTime - 0.5);
    return opening
      ? { player_playhead_time: toMilliseconds(instance, breakTime) }
      : {};
  }

  function sendListRow(name: string, list: AssetList, extra: any = {}) {
    const breakId = breakIdFor(0, list.timeOffset);
    const payload = {
      view_ad_break_id: breakId,
      view_ad_request_id: list.requestId,
      view_ad_break_position: describeBreakPosition(
        list.timeOffset,
        player.getMediaElement?.()?.duration,
      ),
      view_ad_time_offset: describeTimeOffset(instance, list.timeOffset),
      ...listPlayhead(list, breakId),
      ...extra,
    };

    if (openBreakId !== undefined && openBreakId !== breakId) {
      rowsAfterBreak.push([
        name,
        { ...payload, viewer_timestamp: instance.utilityMethods.now() },
      ]);
      return;
    }

    send(name, payload);
  }

  // Shaka plays nothing at these breaks and raises nothing, so the rows of the
  // break itself are sent from here: no fill, or a list that failed (spec 4.7).
  function sendEmptyBreak(list: AssetList) {
    const breakId = breakIdFor(0, list.timeOffset);
    send("adbreakstart", {
      view_ad_break_id: breakId,
      view_ad_request_id: list.requestId,
      view_ad_break_position: describeBreakPosition(
        list.timeOffset,
        player.getMediaElement?.()?.duration,
      ),
      view_ad_time_offset: describeTimeOffset(instance, list.timeOffset),
    });

    if (list.error) {
      send("aderror", {
        view_ad_break_id: breakId,
        view_ad_tag_url: list.url,
        view_ad_error_source: "shaka-ad-manager",
        view_ad_error_code: list.error.code,
        view_ad_error_message: list.error.message,
        view_ad_error_fatal: true,
      });
    }

    send("adbreakend", {});
    // No ad, so the content is what is on screen (spec 4.7).
    releaseContentEvents(true);
  }

  // The request each interstitial break's asset list was fetched with, by
  // break id. The core keeps view_ad_request_id until something replaces it,
  // so a break opened without one would report the previous break's request.
  const listRequestIds = new Map<string, string>();

  // Not on Shaka 4.x, whose interstitials are not reported at all.
  const assetLists = legacyShaka
    ? undefined
    : followAssetLists(player, {
        viewerHasPlayed: () => viewerHasPlayed,
        requested: (list) => {
          if (list.requestId) {
            listRequestIds.set(breakIdFor(0, list.timeOffset), list.requestId);
          }
          sendListRow("adrequest", list, { view_ad_tag_url: list.url });
        },
        answered: (list) =>
          sendListRow("adresponse", list, {
            view_ad_response_count: list.adCount,
          }),
        emptyBreakReached: sendEmptyBreak,
      });

  function openBreakFor(
    ad: ShakaAd,
    breakId: string,
    timeOffset: number | undefined,
    fromIma: boolean,
  ) {
    const sequenceLength = ad.getSequenceLength?.();
    const adDuration = ad.getDuration?.();

    // The break's length, not this ad's. Shaka declares neither, so a pod is
    // estimated from one ad times the pod size. Absent when either is unknown,
    // rather than reporting a single ad's length as the whole break.
    const breakDuration =
      typeof sequenceLength === "number" && sequenceLength > 0
        ? toMilliseconds(instance, (adDuration ?? 0) * sequenceLength)
        : toMilliseconds(instance, adDuration);

    openBreakId = breakId;
    openBreakDuration = breakDuration;
    breakIsIma = fromIma;
    // An interstitial reports its rows at the break's own time, as the hls.js
    // path does (HlsMonitoring adbreakstart): a seek to 0:44 past the 0:40
    // break plays it at 0:44, and its rows read 0:40. Preroll (0), postroll
    // (-1), IMA and stitched (DAI, MediaTailor) breaks keep the live position.
    const interstitial =
      !fromIma &&
      !isAdOfClass(ad, "MediaTailorAd") &&
      !isAdOfClass(ad, "ServerSideAd");
    contentPositionAtBreak =
      interstitial && typeof timeOffset === "number" && timeOffset > 0
        ? timeOffset
        : contentTimeNow();
    dropContentEvents();

    // An interstitial break carries its own list's request id, or none: set
    // to undefined it replaces the previous break's, and is left off the row.
    // An IMA break keeps the id of the request that scheduled it (a VMAP's
    // midrolls all come from one request).
    send("adbreakstart", {
      view_ad_break_id: breakId,
      ...(fromIma ? {} : { view_ad_request_id: listRequestIds.get(breakId) }),
      view_ad_break_position: describeBreakPosition(
        timeOffset,
        player.getMediaElement?.()?.duration,
      ),
      view_ad_duration: breakDuration,
      view_ad_time_offset: describeTimeOffset(instance, timeOffset),
      view_ad_asset_hostname: ad.getMediaUrl?.()
        ? instance.utilityMethods.fetchHost(ad.getMediaUrl() as string)
        : undefined,
    });
  }

  const handlers: Record<string, EventListener> = {
    // One break containing three advertisements raises this three times. The
    // break is opened on the first and left open for the rest, so the break
    // count follows pods rather than ads.
    [AD_EVENTS.started]: guard((event) => {
      const ad: ShakaAd | undefined = event?.ad;

      if (!ad) {
        return;
      }

      // Taken here so it never carries over to a later ad.
      const raisedBeforeStart = impressionBeforeStart;
      impressionBeforeStart = false;

      if (legacyShaka) {
        ignoringInterstitial = isInterstitialAd(ad, event);
        if (ignoringInterstitial) {
          return;
        }
      }

      // Only IMA client-side carries the raw IMA ad.
      const fromIma = event?.sdkAdObject !== undefined;
      const podIndex = ad.getPodIndex?.();
      const timeOffset = ad.getTimeOffset?.();

      const breakId = breakIdFor(podIndex ?? 0, timeOffset ?? 0);

      if (breakId !== openBreakId) {
        closeOpenBreak();
        openBreakFor(ad, breakId, timeOffset, fromIma);
      }

      // IMA's CONTENT_PAUSE_REQUESTED arrives as an ad-started ahead of the
      // STARTED for the same ad. It opens the break, so the content pause
      // Shaka issues next falls inside it, but it is not the ad: a second
      // adplay for the same asset would read as a resume.
      if (event?.originalEvent?.type === IMA_CONTENT_PAUSE_REQUESTED) {
        return;
      }

      const mediaUrl = ad.getMediaUrl?.();
      const adId = orAbsent(ad.getAdId?.());
      const assetIndex = zeroBasedIndex(ad);
      // Every ad of a pod must be its own attempt, and the core keys attempts
      // on the asset id. Shaka returns "" for DAI, MediaTailor and an
      // interstitial with no id, so the position stands in.
      const assetId = adId ?? `${breakId}#${assetIndex ?? 0}`;
      const creativeId = orAbsent(ad.getCreativeAdId?.());
      const advertiser = orAbsent(ad.getAdvertiserName?.());

      // getAdId means two different things and Shaka does not say which is in
      // hand. From a VAST response it is the industry Ad-ID - 6359933237 from
      // Google's sample tag. From a manifest declared break it is the
      // EXT-X-DATERANGE or Event id, "ad1", which names the break in that one
      // playlist and nothing beyond it.
      //
      // Gating on the creative or advertiser being present looked like the way
      // to tell them apart, but Shaka's VAST parser keeps only id, uri,
      // mimeType, isSkippable, skipOffset, clickThroughUrl and tracking - the
      // advertiser and creative are read and discarded - so that test can never
      // pass and the field was always empty, including when a real Ad-ID was
      // sitting right there.
      //
      // Reported unconditionally instead. A customer running an ad server is
      // the one who reads this field and they get the real value; a customer on
      // a plain manifest gets a stable identifier rather than an empty column.
      // view_ad_asset_id carries the same value whenever there is one.

      // adplay, not an impression. Shaka raises this when the ad is selected
      // and attached; nothing has rendered yet and an ad left paused on its
      // first frame reaches here identically. The impression is derived in the
      // core, from playback actually being reported.
      send("adplay", {
        view_ad_break_id: breakId,
        view_ad_asset_id: assetId,
        view_ad_asset_index: assetIndex,
        view_ad_asset_url: mediaUrl ?? undefined,
        view_ad_asset_duration: toMilliseconds(instance, ad.getDuration?.()),

        // Shaka parses the VAST response itself, so these arrive without the
        // integrator dispatching anything. The hls.js and dash.js paths cannot
        // populate them - a manifest carries no VAST.
        view_ad_id: adId,
        view_ad_creative_id: creativeId,
        view_ad_advertiser_name: advertiser,
        view_ad_skip_time_offset: ad.isSkippable?.()
          ? toMilliseconds(instance, ad.getTimeUntilSkippable?.())
          : undefined,
      });

      // Armed last, so an impression Shaka raised before this point - which is
      // every interstitial impression - is not forwarded as is.
      disarmImpression();
      impressionPending = true;
      armDerivedImpression(ad, event, raisedBeforeStart);
      currentAd = ad;
      currentAssetId = assetId;
      currentAssetIndex = assetIndex;

      lastProgressPosition = undefined;
      if (fromIma) {
        stopProgress();
      } else {
        startProgress();
      }
    }),

    [AD_EVENTS.playing]: guard(unlessIgnoring(watchAdElement)),

    // IMA's AdProgressData, in seconds of ad time.
    [AD_EVENTS.progress]: guard(
      unlessIgnoring((event) => {
        const progress = event?.originalEvent?.getAdData?.();
        sendProgress(progress?.currentTime, progress?.duration);
      }),
    ),

    // Both durations are unknown when the ad starts: Shaka returns -1 until the
    // ad's media is ready, and it never sends ad-duration-changed on the
    // interstitial path, so there is nothing to wait for but playback progress.
    // A quarter of the way in the figure is settled.
    //
    // Sent under a name the core has no handler for. Every dispatched event has
    // its payload merged into the view data, so the durations land and ride out
    // on the next beacon without incrementing a count or opening anything.
    [AD_EVENTS.firstQuartile]: guard(
      unlessIgnoring(() => {
        const assetDuration = toMilliseconds(
          instance,
          currentAd?.getDuration?.(),
        );

        if (assetDuration === undefined) {
          return;
        }

        const podSize = currentAd?.getSequenceLength?.();
        const breakDuration =
          typeof podSize === "number" && podSize > 0
            ? assetDuration * podSize
            : assetDuration;

        // Kept so the adbreakend that settles this break reports it too.
        openBreakDuration = breakDuration;

        send("adDurationResolved", {
          view_ad_asset_duration: assetDuration,
          view_ad_duration: breakDuration,
        });
      }),
    ),

    // An impression is a rendered frame, so it can only follow the ad starting.
    // Shaka's interstitial manager raises this one line *before* ad-started,
    // when the ad has been selected and nothing has loaded - an ad that then
    // fails to load raises it just the same.
    //
    // Forwarding that unconditionally does more than overcount: the core reads
    // an impression as proof the ad played and clears it from the failed set,
    // so a break whose ads all failed settles with no errors at all. Gating on
    // the ad having started is what keeps the ad error fields truthful, and it
    // holds for IMA too, whose impression genuinely follows the first frame.
    [AD_EVENTS.impression]: guard(
      unlessIgnoring(() => {
        if (!impressionPending) {
          impressionBeforeStart = true;
          return;
        }

        sendImpression();
      }),
    ),

    [AD_EVENTS.complete]: guard(
      unlessIgnoring(() => {
        disarmImpression();
        stopProgress(true);
        send("adended", {
          view_ad_break_id: openBreakId,
          view_ad_asset_id: currentAssetId,
          view_ad_asset_index: currentAssetIndex,
        });
      }),
    ),

    // The viewer skipped. Its own terminal, never an adended: the core counts
    // it as a skip, or as abandoned when no frame had rendered. Shaka's
    // interstitial manager raises this before it tears the ad down; IMA raises
    // it after, which the core tolerates because no adended follows a skip.
    [AD_EVENTS.skipped]: guard(
      unlessIgnoring(() => {
        disarmImpression();
        stopProgress(true);
        send("adskipped", {
          view_ad_break_id: openBreakId,
          view_ad_asset_id: currentAssetId,
        });
      }),
    ),

    // The viewer clicked through the ad. A row per click; the core counts
    // one per attempt. view_ad_click_url is not sent (Q8): neither the IMA ad
    // nor any Shaka ad class exposes the click-through URL publicly; IMA keeps
    // it behind a private, minified accessor.
    [AD_EVENTS.clicked]: guard(
      unlessIgnoring(() => {
        send("adclick", {});
      }),
    ),

    // An ad outside the attached content player is paused and resumed where the
    // core cannot see it. Told as the element's own pause and play, the core
    // treats it as it does an ad in the content element: adPause, the stall
    // detector and ad playing time stop, paused time counts, and the play is
    // the resume adPlay of the same ad. A dispatched adpause would only make
    // the row (spec C1).
    //
    // The browser also pauses an ad that has reached its end. The core leaves
    // that one out by the ad's position, so the position is read first.
    [AD_EVENTS.paused]: guard(
      unlessIgnoring(() => {
        if (
          !viewerHasPlayed ||
          openBreakId === undefined ||
          !adOutsideContentPlayer()
        ) {
          return;
        }

        if (progressTimer !== undefined) {
          pollProgress();
        }
        adIsPaused = true;
        send("pause", {});
      }),
    ),

    // Then the first frame after the resume, for the resume adPlaying. IMA's
    // element is out of reach; it raises RESUMED as the ad plays on. An ad
    // paused before its first frame still has its impression to come.
    [AD_EVENTS.resumed]: guard(
      unlessIgnoring(() => {
        if (!adIsPaused || openBreakId === undefined) {
          return;
        }

        adIsPaused = false;
        send("play", {});

        if (impressionPending) {
          return;
        }

        const resumeShown = () => send("adimpression", {});
        if (breakIsIma || !onAdElementPlaying(resumeShown)) {
          resumeShown();
        }
      }),
    ),

    // Two different error shapes arrive here. Shaka's own interstitial manager
    // sets originalEvent to a shaka.util.Error, which carries code, category
    // and data. Google IMA sends an AdErrorEvent, whose detail is reached
    // through getError(). Neither exposes the other's properties, so both are
    // read rather than assuming the mechanism in use.
    //
    // The event carries no ad in Shaka 5, so the ad is the one last started.
    // Both managers drop the ad on any error, so every error is fatal to it.
    [AD_EVENTS.error]: guard((event) => {
      const imaError = event?.originalEvent?.getError?.();

      if (ignoringInterstitial && !imaError) {
        return;
      }

      const detail = imaError ?? event?.originalEvent ?? event;

      // This ad is over, so a later impression cannot belong to it.
      disarmImpression();
      stopProgress();

      const code = detail?.getErrorCode?.() ?? detail?.code;
      const message =
        detail?.getMessage?.() ||
        detail?.message ||
        // A compiled Shaka build strips the message, leaving the category and
        // the failing uri in data as the only description of what happened.
        (detail?.data ? String(detail.data) : undefined);

      // No fill: IMA's loader found no ads, so no ads manager and no
      // ads-loaded. The request and its empty response are reported, inside a
      // break of their own so the core can settle it as no_fill (spec 4.7).
      // No aderror: that would count an attempt, and nothing was attempted.
      if (
        imaError &&
        openBreakId === undefined &&
        IMA_NO_ADS_ERROR_CODES.has(Number(code))
      ) {
        const requestId = nextRequestId();
        pendingLoadTime = undefined;
        send("adrequest", {
          view_ad_break_id: requestId,
          view_ad_request_id: requestId,
        });
        send("adresponse", {
          view_ad_break_id: requestId,
          view_ad_request_id: requestId,
          view_ad_response_count: 0,
        });
        send("adbreakstart", { view_ad_break_id: requestId });
        send("adbreakend", {});
        releaseContentEvents(true);
        return;
      }

      const error = {
        view_ad_asset_id: currentAssetId,
        view_ad_error_source: imaError ? "google-ima" : "shaka-ad-manager",
        view_ad_error_message: orAbsent(message),
        view_ad_error_code:
          code === undefined || code === null ? undefined : String(code),
        view_ad_error_fatal: true,
      };

      if (openBreakId !== undefined) {
        send("aderror", {
          ...error,
          view_ad_break_id: openBreakId,
        });
        return;
      }

      // An error with no break open (an IMA request that failed before any
      // ad started) still has to sit inside one, or the core cannot settle it.
      const breakId = `error-${++errorBreakCount}`;
      send("adbreakstart", { view_ad_break_id: breakId });
      send("aderror", { ...error, view_ad_break_id: breakId });
      send("adbreakend", {});
      releaseContentEvents(true);
    }),

    // The only end-of-break signal IMA client-side (in its default
    // multi-element mode), DAI and MediaTailor raise. IMA stops once per break.
    // The others stop once per ad, so the break closes on the last ad of the
    // pod. Interstitials also raise ad-break-ended; whichever arrives first
    // closes the break and the other finds nothing open.
    [AD_EVENTS.stopped]: guard(
      unlessIgnoring(() => {
        stopProgress();

        if (openBreakId === undefined) {
          return;
        }

        if (!breakIsIma) {
          const position = currentAd?.getPositionInSequence?.();
          const podSize = currentAd?.getSequenceLength?.();

          if (
            typeof position === "number" &&
            typeof podSize === "number" &&
            position < podSize
          ) {
            return;
          }
        }

        closeOpenBreak();
      }),
    ),

    // Each of these marks the whole pod being done. IMA raises
    // all-ads-completed only after the last break of the schedule, so its
    // earlier breaks close on ad-stopped above.
    [AD_EVENTS.allCompleted]: guard(
      unlessIgnoring(() => {
        closeOpenBreak();
      }),
    ),

    [AD_EVENTS.breakEnded]: guard(
      unlessIgnoring(() => {
        closeOpenBreak();
      }),
    ),

    [AD_EVENTS.contentResume]: guard(
      unlessIgnoring(() => {
        closeOpenBreak();
      }),
    ),

    // Every manager raises this, but only IMA client-side's is a top-level ad
    // decision (spec 9.5). Interstitials raise it once per ad when the ad's
    // media loads, DAI and MediaTailor when their stream or tracking loads.
    // It is only remembered here; see ima-ad-manager-loaded.
    [AD_EVENTS.loaded]: guard(
      unlessIgnoring((event) => {
        const loadTime = event?.loadTime;
        pendingLoadTime =
          typeof loadTime === "number" &&
          Number.isFinite(loadTime) &&
          loadTime >= 0
            ? loadTime
            : undefined;
      }),
    ),

    // The ad response is in: the request is reported now, dated back by
    // Shaka's load time to when it left, then the response. The integrator
    // makes the request (requestClientSideAds), so this is the first point at
    // which the SDK sees it.
    //
    // The break the request was for is named only when it is the preroll: a
    // schedule with no cue points is a single VAST, played at once, and one
    // with a cue at 0 opens with a preroll. A VMAP's later breaks are fetched
    // by IMA itself with no event, so they have no request row.
    //
    // The response's ad count is not known until the ads play (IMA exposes
    // the pod size only on the ad), so it is sent only as 0, for no fill.
    [AD_EVENTS.imaManagerLoaded]: guard(
      unlessIgnoring((event) => {
        scheduleIsIma = true;
        const cuePoints = event?.imaAdManager?.getCuePoints?.();
        const requestId = nextRequestId();
        const opensWithPreroll =
          !Array.isArray(cuePoints) ||
          cuePoints.length === 0 ||
          cuePoints.includes(0);
        const breakId = opensWithPreroll ? PREROLL_BREAK_ID : requestId;

        const sentAt =
          pendingLoadTime === undefined
            ? undefined
            : instance.utilityMethods.now() -
              Math.round(pendingLoadTime * 1000);
        pendingLoadTime = undefined;

        // Left out rather than undefined when unknown: the core spreads the
        // payload over its own timestamp, so an undefined one would erase it.
        send("adrequest", {
          view_ad_break_id: breakId,
          view_ad_request_id: requestId,
          ...(sentAt === undefined ? {} : { viewer_timestamp: sentAt }),
        });
        send("adresponse", {
          view_ad_break_id: breakId,
          view_ad_request_id: requestId,
        });
      }),
    ),

    [AD_EVENTS.imaStreamManagerLoaded]: guard((event) => {
      imaStreamManager = event?.imaStreamManager;
    }),

    // The schedule, known before playback reaches any of it. A preroll at
    // offset zero can therefore be reported as requested even if it never
    // fills, which is what makes view_preroll_played a fill rate.
    //
    // prerollRequested is sent alongside it rather than instead: scheduled is
    // the denominator, requested is what stamps the time the wait began, and
    // without the second view_preroll_load_time has nothing to measure from.
    [AD_EVENTS.cuepoints]: guard((event) => {
      const cuePoints: any[] = event?.cuepoints ?? [];

      // Kept once true: Shaka takes a preroll off this list as it starts it,
      // just ahead of ad-started.
      if (cuePoints.some((point) => point?.start === 0)) {
        prerollDue = !scheduleIsIma;
        player.fp.dispatch("prerollScheduled", {});
        player.fp.dispatch("prerollRequested", {});
      }
    }),
  };

  Object.entries(handlers).forEach(([eventName, handler]) => {
    adManager.addEventListener(eventName, handler);
  });

  return {
    detach: () => {
      Object.entries(handlers).forEach(([eventName, handler]) => {
        adManager.removeEventListener?.(eventName, handler);
      });
      // A break the viewer never reached was never reported, so it is not
      // closed either.
      if (heldAdEvents.length > 0) {
        heldAdEvents.length = 0;
        openBreakId = undefined;
      }
      rowsAfterBreak.length = 0;
      releaseContentEvents();
      assetLists?.detach();
      stopWatchingAdElement();
      // A view that ends mid-break would otherwise leave the core's ad flag
      // set, which suppresses content events until its watchdog fires.
      closeOpenBreak();
      imaStreamManager = undefined;
    },

    contentPlayed: () => {
      viewerHasPlayed = true;
      releaseHeldAdEvents();
      assetLists?.contentPlayed();
    },

    holdContentEvent,

    // Asked by the core's idle watchdog before it closes a break on its own.
    // True while Shaka still has an ad of the open break on screen, however
    // long it has been stalled; the core's hard cap still applies. Undefined
    // on Shaka 4.x, which cannot say, so the watchdog decides.
    isBreakOpen: () => {
      if (typeof adManager.getCurrentAd !== "function") {
        return undefined;
      }

      return openBreakId !== undefined && adManager.getCurrentAd() != null;
    },

    // Held at the break's start while it is open, so the playhead does not
    // follow an ad played in the content element, nor DAI's stitched ads.
    contentPlayhead: () =>
      openBreakId !== undefined && contentPositionAtBreak !== undefined
        ? contentPositionAtBreak
        : contentTimeNow(),

    // What the viewer sees move, for the stall detector. IMA's own element is
    // not reachable, so its position is read off the ad.
    mediaTime: () => {
      try {
        const ad = adOutsideContentPlayer();

        if (!ad) {
          return undefined;
        }

        // Not IMA client-side, so an interstitial (DAI and MediaTailor play in
        // the attached content player). Decided by the break
        // rather than the ad's class, which needs the Shaka namespace.
        if (!breakIsIma) {
          const time = adManager
            .getInterstitialPlayer?.()
            ?.getMediaElement?.()?.currentTime;
          return typeof time === "number" ? time : undefined;
        }

        const duration = ad.getDuration?.();
        const remaining = ad.getRemainingTime?.();
        return typeof duration === "number" &&
          typeof remaining === "number" &&
          duration > 0 &&
          remaining >= 0
          ? duration - remaining
          : undefined;
      } catch {
        return undefined;
      }
    },

    adPaused: () => {
      try {
        return adOutsideContentPlayer()?.isPaused?.();
      } catch {
        return undefined;
      }
    },
  };
}
