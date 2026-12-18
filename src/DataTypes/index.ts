type PlayerStats = {
  height: number;
  width: number;
  droppedFrames: number;
};

// Mirrors the subset of shaka.extern.Track the adapter reads. `bandwidth` is
// the whole variant, video and audio together - `audioBandwidth` is the audio
// share of it, not something to add on top.
// The subset of shaka.extern.IAd the adapter reads. Every method is optional:
// getCreativeAdId and getAdvertiserName are absent on older builds, and an ad
// from one mechanism may not implement what another does.
type ShakaAd = {
  getAdId?: () => string | null;
  getCreativeAdId?: () => string | null;
  getAdvertiserName?: () => string | null;
  getDuration?: () => number;
  getRemainingTime?: () => number;
  getMediaUrl?: () => string | null;
  getPodIndex?: () => number;
  getPositionInSequence?: () => number;
  getSequenceLength?: () => number;
  getTimeOffset?: () => number;
  getTimeUntilSkippable?: () => number;
  isSkippable?: () => boolean;
  isPaused?: () => boolean;
  isUsingAnotherMediaElement?: () => boolean;
};

type AdManager = {
  addEventListener: (event: string, callback: EventListener) => void;
  removeEventListener?: (event: string, callback: EventListener) => void;
  // Shaka 5: the ad on screen, set before ad-started and cleared before
  // ad-stopped. Absent on 4.x.
  getCurrentAd?: () => ShakaAd | null;
  // Shaka 5: the player that renders interstitials. Creates the interstitial
  // manager if there is none, so only called while an interstitial plays.
  getInterstitialPlayer?: () => {
    getMediaElement?: () => HTMLMediaElement | null;
  } | null;
};

// What the ad adapter tells the core's hooks. Each returns undefined when it
// has nothing to add, and the hook then reads the content element as before.
type AdTrackingHandle = {
  detach: () => void;
  // Called after the SDK has dispatched the content element's play
  contentPlayed: () => void;
  // True for a content element event the adapter sends later or drops: a
  // waiting or playing while a preroll is due, and the content's play, playing,
  // pause and waiting while an ad plays in another element
  holdContentEvent: (eventName: string) => boolean;
  // fetchAdBreakOpen
  isBreakOpen: () => boolean | undefined;
  // fetchPlayheadTime, seconds on the content timeline
  contentPlayhead: () => number | undefined;
  // fetchMediaTime, seconds on whatever the viewer is watching
  mediaTime: () => number | undefined;
  // player_is_paused, for an ad rendered outside the content element
  adPaused: () => boolean | undefined;
};

type ManifestVariant = {
  id: number;
  audio?: { bandwidth?: number } | null;
};

type Manifest = {
  variants?: ManifestVariant[];
};

type VariantTrack = {
  active: boolean;
  id?: number;
  bandwidth?: number;
  videoCodec?: string | null;
  frameRate?: number | null;
  width?: number | null;
  height?: number | null;
  audioCodec?: string | null;
  audioBandwidth?: number | null;
  hdr?: string | null;
  language?: string;
};

type NetworkingEngine = {
  registerResponseFilter: (
    callback: (requestType: string, options: any, context?: any) => void,
  ) => void;
  unregisterResponseFilter?: (
    callback: (requestType: string, options: any, context?: any) => void,
  ) => void;
  registerRequestFilter?: (
    callback: (requestType: string, request: any, context?: any) => void,
  ) => void;
  unregisterRequestFilter?: (
    callback: (requestType: string, request: any, context?: any) => void,
  ) => void;
};

type EventsInterface = {
  data: Record<string, any>;
  automaticErrorTracking?: boolean;
  fetchPlayheadTime?: () => number;
  fetchMediaTime?: () => number;
  fetchAdBreakOpen?: () => boolean | undefined;
  fetchStateData?: () => Record<string, any>;
};

type UtilityInterface = {
  convertSecToMs: (seconds: number) => number;
  generateIdToken: () => string;
  now: () => number;
  fetchHost: (uri: string) => string;
};

type CoreInterface = {
  utilityMethods: UtilityInterface;
  dispatch: (token: string, eventName: string, data?: any) => void;
  configure: (token: string, options: EventsInterface) => void;
};

type VideoPlayer = {
  getMediaElement: () => HTMLMediaElement | null;
  getStats: () => PlayerStats;
  getVariantTracks: () => VariantTrack[];
  getManifest?: () => Manifest | null;
  getPlayheadTimeAsDate?: () => Date | null;
  getAdManager?: () => AdManager | null;
  getAssetUri: () => string;
  constructor: { version: string };
  getNetworkingEngine: () => NetworkingEngine;
  addEventListener: (event: string, callback: EventListener) => void;
  removeEventListener: (event: string, callback: EventListener) => void;
  fp: {
    dispatch: (eventName: string, data?: any) => void;
    destroy: () => void;
  };
};

export type {
  PlayerStats,
  Manifest,
  ManifestVariant,
  ShakaAd,
  AdManager,
  AdTrackingHandle,
  VariantTrack,
  NetworkingEngine,
  EventsInterface,
  UtilityInterface,
  CoreInterface,
  VideoPlayer,
};
