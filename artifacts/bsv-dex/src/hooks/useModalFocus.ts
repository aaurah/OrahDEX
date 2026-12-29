import { useEffect, useRef, useState, type RefObject } from "react";
import { nextTrapIndex, pushModal, removeModal, isTopModal } from "@/lib/mobileA11y.mjs";

// One token per open dialog; only the topmost dialog handles Tab (A11Y-01
// nested sheets: order-type over order form must not compete for focus).
const modalStack: object[] = [];

const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

function focusableIn(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(
    (el) => !el.hasAttribute("disabled") && el.getClientRects().length > 0,
  );
}

/**
 * Modal focus management for bottom-sheet dialogs (A11Y-01):
 * - captures the opener and restores focus to it on close,
 * - moves initial focus into the dialog (the container itself, so no
 *   on-screen keyboard pops up from an auto-focused input),
 * - traps Tab / Shift+Tab inside the dialog,
 * - isolates the background with `inert` + `aria-hidden` on every other
 *   top-level body child (the dialog is portalled to <body>), restoring
 *   prior values on close. Nested dialogs stack: the inner dialog inerts
 *   the outer one, only the topmost dialog traps Tab, closing the inner
 *   restores the outer (and focus to its opener), and closing the final
 *   dialog restores focus to the original opener.
 */
export function useModalFocus(open: boolean, containerRef: RefObject<HTMLElement | null>) {
  const openerRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const container = containerRef.current;
    if (!container) return;
    openerRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const token = {};
    pushModal(modalStack, token);

    // Background isolation.
    const overlayRoot = container.closest("body > *") ?? container;
    const isolated: { el: HTMLElement; inert: boolean; ariaHidden: string | null }[] = [];
    for (const child of Array.from(document.body.children)) {
      if (child === overlayRoot || !(child instanceof HTMLElement)) continue;
      isolated.push({
        el: child,
        inert: child.hasAttribute("inert"),
        ariaHidden: child.getAttribute("aria-hidden"),
      });
      child.setAttribute("inert", "");
      child.setAttribute("aria-hidden", "true");
    }

    // Initial focus: dialog container (tabIndex={-1}), not an input.
    container.focus({ preventScroll: true });

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Tab") return;
      // Nested dialogs: underlying sheets stand down until topmost again.
      if (!isTopModal(modalStack, token)) return;
      const items = focusableIn(container);
      if (items.length === 0) {
        event.preventDefault();
        container.focus({ preventScroll: true });
        return;
      }
      const current = items.indexOf(document.activeElement as HTMLElement);
      const next = nextTrapIndex(items.length, current, event.shiftKey);
      // Only intercept at the edges (or when focus escaped the dialog) so
      // natural tab order inside the dialog is preserved.
      const atEdge = current === -1 || (event.shiftKey ? current === 0 : current === items.length - 1);
      if (!atEdge) return;
      event.preventDefault();
      items.find((_, i) => i === next)?.focus({ preventScroll: true });
    };
    document.addEventListener("keydown", onKeyDown, true);

    return () => {
      removeModal(modalStack, token);
      document.removeEventListener("keydown", onKeyDown, true);
      for (const { el, inert, ariaHidden } of isolated) {
        if (!inert) el.removeAttribute("inert");
        if (ariaHidden === null) el.removeAttribute("aria-hidden");
        else el.setAttribute("aria-hidden", ariaHidden);
      }
      const opener = openerRef.current;
      openerRef.current = null;
      if (opener && opener.isConnected && !opener.hasAttribute("disabled")) {
        opener.focus({ preventScroll: true });
      }
    };
  }, [open, containerRef]);
}

/** Tracks page visibility for pausing non-essential polling (PERF-01). */
export function usePageVisible(): boolean {
  const [visible, setVisible] = useState(
    () => typeof document === "undefined" || document.visibilityState === "visible",
  );
  useEffect(() => {
    const onChange = () => setVisible(document.visibilityState === "visible");
    document.addEventListener("visibilitychange", onChange);
    return () => document.removeEventListener("visibilitychange", onChange);
  }, []);
  return visible;
}
