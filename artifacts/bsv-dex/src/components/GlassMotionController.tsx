import { useEffect, useState } from "react";
import { Move } from "lucide-react";
import { useToast } from "@/hooks/use-toast";
import {
  disableGlassTilt,
  enableGlassTilt,
  isGlassTiltEnabled,
  subscribeGlassTiltChange,
} from "@/lib/glassMotion";

const GLASS_SURFACE_SELECTOR = [
  ".glass-surface",
  ".glass-overlay",
  ".glass-strong",
  ".glass-nav",
  ".glass-motion-surface",
  '[class*="bg-card"]',
  '[class*="bg-popover"]',
  `:is(div, section, article, aside)[class*="rounded-"]:is(
    [class*="bg-white/"],
    [class*="bg-black/"],
    [class*="bg-background/"]
  ):not([role="button"]):not([class*="animate-pulse"]):not(:has(
    .chart-container,
    [data-chart],
    .tradingview-widget-container,
    .order-book,
    [data-order-book]
  ))`,
].join(",");

const clamp = (value: number, min: number, max: number) =>
  Math.max(min, Math.min(max, value));

function GlassTiltState() {
  const [enabled, setEnabled] = useState(isGlassTiltEnabled);

  useEffect(() => subscribeGlassTiltChange(() => setEnabled(isGlassTiltEnabled())), []);

  useEffect(() => {
    const root = document.documentElement;
    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
    let activeSurface: HTMLElement | null = null;
    let pointerFrame = 0;
    let latestPointer: PointerEvent | null = null;

    const clearPointerHighlight = () => {
      activeSurface?.style.removeProperty("--glass-pointer-x");
      activeSurface?.style.removeProperty("--glass-pointer-y");
      activeSurface = null;
    };

    const updatePointer = () => {
      pointerFrame = 0;
      const event = latestPointer;
      latestPointer = null;
      if (!event || reducedMotion.matches) return;

      root.style.setProperty("--glass-motion-x", `${clamp((event.clientX / window.innerWidth) * 100, 0, 100)}%`);
      root.style.setProperty("--glass-motion-y", `${clamp((event.clientY / window.innerHeight) * 100, 0, 100)}%`);
      const target = event.target instanceof Element
        ? event.target.closest<HTMLElement>(GLASS_SURFACE_SELECTOR)
        : null;
      if (target !== activeSurface) clearPointerHighlight();
      if (!target) return;

      const rect = target.getBoundingClientRect();
      if (!rect.width || !rect.height) return;
      activeSurface = target;
      target.style.setProperty("--glass-pointer-x", `${clamp(((event.clientX - rect.left) / rect.width) * 100, 0, 100)}%`);
      target.style.setProperty("--glass-pointer-y", `${clamp(((event.clientY - rect.top) / rect.height) * 100, 0, 100)}%`);
    };

    const onPointerMove = (event: PointerEvent) => {
      if (reducedMotion.matches) return;
      latestPointer = event;
      if (!pointerFrame) pointerFrame = window.requestAnimationFrame(updatePointer);
    };

    const onPointerLeave = () => {
      if (pointerFrame) window.cancelAnimationFrame(pointerFrame);
      pointerFrame = 0;
      latestPointer = null;
      clearPointerHighlight();
      root.style.setProperty("--glass-motion-x", "50%");
      root.style.setProperty("--glass-motion-y", "50%");
    };
    const onDeviceOrientation = (event: DeviceOrientationEvent) => {
      if (!enabled || reducedMotion.matches || event.gamma === null || event.beta === null) return;
      const x = clamp(50 + event.gamma * 1.2, 18, 82);
      const y = clamp(50 + event.beta * 0.45, 18, 82);
      root.style.setProperty("--glass-motion-x", `${x}%`);
      root.style.setProperty("--glass-motion-y", `${y}%`);
    };
    const onMotionPreferenceChange = () => {
      if (!reducedMotion.matches) return;
      if (pointerFrame) window.cancelAnimationFrame(pointerFrame);
      pointerFrame = 0;
      latestPointer = null;
      clearPointerHighlight();
      root.style.setProperty("--glass-motion-x", "50%");
      root.style.setProperty("--glass-motion-y", "50%");
    };

    root.style.setProperty("--glass-motion-x", "50%");
    root.style.setProperty("--glass-motion-y", "50%");
    window.addEventListener("pointermove", onPointerMove, { passive: true });
    window.addEventListener("pointerdown", onPointerMove, { passive: true });
    window.addEventListener("pointerleave", onPointerLeave);
    reducedMotion.addEventListener("change", onMotionPreferenceChange);
    if (enabled) window.addEventListener("deviceorientation", onDeviceOrientation, true);

    return () => {
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerdown", onPointerMove);
      window.removeEventListener("pointerleave", onPointerLeave);
      window.removeEventListener("deviceorientation", onDeviceOrientation, true);
      reducedMotion.removeEventListener("change", onMotionPreferenceChange);
      if (pointerFrame) window.cancelAnimationFrame(pointerFrame);
      clearPointerHighlight();
      root.style.removeProperty("--glass-motion-x");
      root.style.removeProperty("--glass-motion-y");
    };
  }, [enabled]);

  return null;
}

export function GlassMotionController() {
  return (
    <>
      <GlassTiltState />
      <div className="glass-motion-overlay" aria-hidden="true" />
    </>
  );
}

export function GlassMotionToggle() {
  const [enabled, setEnabled] = useState(isGlassTiltEnabled);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");
  const { toast } = useToast();
  const touchDevice = typeof window !== "undefined" && (
    navigator.maxTouchPoints > 0 || window.matchMedia("(max-width: 767px)").matches
  );

  useEffect(() => subscribeGlassTiltChange(() => setEnabled(isGlassTiltEnabled())), []);

  const toggle = async () => {
    if (busy) return;
    if (enabled) {
      disableGlassTilt();
      setStatus("Tilt lighting disabled.");
      return;
    }
    setBusy(true);
    setStatus("");
    try {
      const result = await enableGlassTilt();
      if (result === "enabled") {
        const description = "Tilt your device to move the glass highlight.";
        setStatus(`Tilt lighting enabled. ${description}`);
        toast({ title: "Glass motion enabled", description });
      } else if (result === "denied") {
        const description = "Motion access was not granted. Check your browser permissions and try again.";
        setStatus(description);
        toast({ title: "Motion permission not granted", description, variant: "destructive" });
      } else {
        const description = "Motion sensors are unavailable on this device. Pointer lighting remains available on desktop.";
        setStatus(description);
        toast({ title: "Motion sensors unavailable", description });
      }
    } finally {
      setBusy(false);
    }
  };

  if (!touchDevice) return null;

  return (
    <>
      <button
        type="button"
        onClick={toggle}
        disabled={busy}
        aria-label={enabled ? "Disable glass tilt lighting" : "Enable glass tilt lighting"}
        aria-pressed={enabled}
        title={enabled ? "Glass tilt lighting on" : "Glass tilt lighting"}
        data-testid="button-glass-tilt"
        className={`relative flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border transition-colors ${
          enabled
            ? "border-primary/35 bg-primary/10 text-primary"
            : "border-transparent bg-secondary/50 text-muted-foreground hover:bg-secondary hover:text-foreground"
        } disabled:opacity-60`}
      >
        <Move size={17} aria-hidden="true" />
        {enabled && <span className="absolute right-1.5 top-1.5 h-1.5 w-1.5 rounded-full bg-primary" />}
      </button>
      <span role="status" aria-live="polite" className="sr-only">{status}</span>
    </>
  );
}
