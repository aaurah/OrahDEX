const GLASS_TILT_KEY = "orahdex:glass-tilt-enabled";
const GLASS_TILT_EVENT = "orahdex:glass-tilt-change";
let sessionGlassTiltEnabled = false;

export type GlassTiltResult = "enabled" | "denied" | "unsupported";

export function isGlassTiltEnabled(): boolean {
  try {
    return localStorage.getItem(GLASS_TILT_KEY) === "true" || sessionGlassTiltEnabled;
  } catch {
    return sessionGlassTiltEnabled;
  }
}

function notifyGlassTiltChange() {
  window.dispatchEvent(new Event(GLASS_TILT_EVENT));
}

export function subscribeGlassTiltChange(listener: () => void): () => void {
  window.addEventListener(GLASS_TILT_EVENT, listener);
  return () => window.removeEventListener(GLASS_TILT_EVENT, listener);
}

export function disableGlassTilt(): void {
  sessionGlassTiltEnabled = false;
  try {
    localStorage.removeItem(GLASS_TILT_KEY);
  } catch {
    // The current session still receives the disabled event.
  }
  notifyGlassTiltChange();
}

export async function enableGlassTilt(): Promise<GlassTiltResult> {
  if (typeof window === "undefined" || typeof DeviceOrientationEvent === "undefined") {
    return "unsupported";
  }

  const orientationApi = DeviceOrientationEvent as unknown as {
    requestPermission?: () => Promise<string>;
  };

  if (orientationApi.requestPermission) {
    try {
      const permission = await orientationApi.requestPermission.call(DeviceOrientationEvent);
      if (permission !== "granted") return "denied";
    } catch {
      return "denied";
    }
  }

  sessionGlassTiltEnabled = true;
  try {
    localStorage.setItem(GLASS_TILT_KEY, "true");
  } catch {
    // Keep the opt-in for this session even when storage is unavailable.
  }
  notifyGlassTiltChange();
  return "enabled";
}
