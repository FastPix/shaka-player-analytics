import type { VideoPlayer } from "../DataTypes/index";

// An HLS interstitial that names a list of ads (X-ASSET-LIST) rather than one
// ad. Fetching the list is an ad decision request (spec 4.2). Shaka raises no
// ad event for it, and none at all for a list that is empty or fails to load,
// so it is followed through the player's own public events and filters.
export type AssetList = {
  url: string;
  // As Shaka's getTimeOffset reports it: 0 for a preroll, -1 for a postroll.
  timeOffset: number;
  requestId?: string;
  // The number of ads in the answer. Unset until it arrives.
  adCount?: number;
  error?: { code?: string; message: string };
};

type AssetListHandlers = {
  viewerHasPlayed: () => boolean;
  requested: (list: AssetList) => void;
  answered: (list: AssetList) => void;
  // Playback got to a break that has nothing to play: no ads in its list, or
  // no list. Called once per break.
  emptyBreakReached: (list: AssetList) => void;
};

// How far past a break's start still counts as playing into it rather than
// seeking over it. Shaka uses one second; timeupdate comes every 250 ms.
const REACHED_WINDOW_SECONDS = 1.5;

// Shaka adds its own parameters to the list's URL, and may re-encode it.
function comparableUrl(url: string): string {
  if (url.startsWith("data:")) {
    return url;
  }

  try {
    const parsed = new URL(url);
    parsed.searchParams.delete("_HLS_primary_id");
    parsed.searchParams.delete("_HLS_start_offset");
    parsed.searchParams.sort();
    return parsed.href;
  } catch {
    return url;
  }
}

function readAdCount(data: BufferSource): number | undefined {
  try {
    const assets = JSON.parse(new TextDecoder().decode(data))?.ASSETS;
    return Array.isArray(assets) ? assets.length : undefined;
  } catch {
    return undefined;
  }
}

// Every callback runs inside this. A filter that throws fails Shaka's request.
function guard<T extends unknown[]>(callback: (...args: T) => void) {
  return (...args: T) => {
    try {
      callback(...args);
    } catch {
      // Not worth interrupting playback over.
    }
  };
}

export function followAssetLists(
  player: VideoPlayer,
  handlers: AssetListHandlers,
) {
  const lists = new Map<string, AssetList>();
  // Shaka hands out the same request object for every attempt, and the same
  // context object with the request and its response.
  const unanswered: Array<{ request: any; context: any; list: AssetList }> = [];
  let requestCount = 0;
  let element: HTMLMediaElement | undefined;

  const contentTime = () => element?.currentTime ?? 0;

  function hasReached(list: AssetList): boolean {
    if (list.timeOffset === 0) {
      return handlers.viewerHasPlayed();
    }
    if (list.timeOffset < 0) {
      return element?.ended === true;
    }
    const past = contentTime() - list.timeOffset;
    return past >= 0 && past < REACHED_WINDOW_SECONDS;
  }

  // The element's last timeupdate comes before its pause and ended, so an
  // empty postroll is reported ahead of the content's ended (spec 5).
  const checkEmptyBreaks = guard(() => {
    // While an ad plays the content is detached or held at its break.
    if (
      !player.getMediaElement() ||
      player.getAdManager?.()?.getCurrentAd?.()
    ) {
      return;
    }

    lists.forEach((list, id) => {
      if ((list.adCount === 0 || list.error) && hasReached(list)) {
        lists.delete(id);
        handlers.emptyBreakReached(list);
      }
    });
  });

  // Raised once per date range, as the playlist is parsed and ahead of any
  // request for its list.
  const onRegion = guard((event: any) => {
    const { id, startTime, values } = event?.detail ?? {};
    const attribute = (key: string) =>
      values?.find((value: any) => value?.key === key)?.data;
    const url = attribute("X-ASSET-LIST");

    // Shaka plays the single ad when a break names both.
    if (!id || !url || attribute("X-ASSET-URI") || lists.has(id)) {
      return;
    }

    const cue = String(attribute("CUE") ?? attribute("X-CUE") ?? "");
    let timeOffset = startTime;
    if (cue.includes("PRE")) {
      timeOffset = 0;
    } else if (cue.includes("POST")) {
      timeOffset = -1;
    }
    lists.set(id, { url, timeOffset });

    if (!element) {
      element = player.getMediaElement() ?? undefined;
      element?.addEventListener("timeupdate", checkEmptyBreaks);
    }
  });

  // Breaks can share one list URL. The request is then for the nearest break
  // that has not asked yet: Shaka asks as playback approaches each.
  function listFor(url: string): AssetList | undefined {
    const distance = (list: AssetList) =>
      (list.requestId ? 1e9 : 0) +
      (list.timeOffset < 0 ? 1e8 : Math.abs(list.timeOffset - contentTime()));

    return [...lists.values()]
      .filter((list) => comparableUrl(list.url) === url)
      .sort((a, b) => distance(a) - distance(b))[0];
  }

  // Shaka runs request filters again for each retry; that is still one request.
  const onRequest = guard((_type: any, request: any, context: any) => {
    if (unanswered.some((entry) => entry.request === request)) {
      return;
    }

    const list = listFor(comparableUrl(String(request?.uris?.[0] ?? "")));

    if (!list) {
      return;
    }

    list.requestId = `asset-list-request-${++requestCount}`;
    list.adCount = undefined;
    list.error = undefined;
    unanswered.push({ request, context, list });
    handlers.requested(list);
  });

  const onResponse = guard((_type: any, response: any, context: any) => {
    const index = unanswered.findIndex((entry) => entry.context === context);

    if (index < 0) {
      return;
    }

    const [{ list }] = unanswered.splice(index, 1);
    list.adCount = readAdCount(response.data);
    // Not a list at all, and Shaka drops the break.
    list.error =
      list.adCount === undefined
        ? { message: "Asset list is not valid" }
        : undefined;
    handlers.answered(list);
    checkEmptyBreaks();
  });

  // Raised for each failed attempt. A retry that works clears the error.
  const onDownloadFailed = guard((event: any) => {
    const list = unanswered.find(
      (entry) => entry.request === event.request,
    )?.list;

    if (!list || event.aborted) {
      return;
    }

    const status = event.httpResponseCode;
    list.error = {
      code: event.error?.code ? String(event.error.code) : undefined,
      message: status
        ? `Asset list request failed (status ${status})`
        : "Asset list request failed",
    };
  });

  const networkingEngine = player.getNetworkingEngine?.();
  player.addEventListener("timelineregionadded", onRegion);
  player.addEventListener("downloadfailed", onDownloadFailed);
  networkingEngine?.registerRequestFilter?.(onRequest);
  networkingEngine?.registerResponseFilter?.(onResponse);

  return {
    contentPlayed: checkEmptyBreaks,
    detach: () => {
      player.removeEventListener("timelineregionadded", onRegion);
      player.removeEventListener("downloadfailed", onDownloadFailed);
      networkingEngine?.unregisterRequestFilter?.(onRequest);
      networkingEngine?.unregisterResponseFilter?.(onResponse);
      element?.removeEventListener("timeupdate", checkEmptyBreaks);
      lists.clear();
      unanswered.length = 0;
    },
  };
}
