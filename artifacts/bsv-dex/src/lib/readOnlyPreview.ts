import { routePreviewApiRequest } from "./previewApiRoute";

export const READ_ONLY_PREVIEW = import.meta.env.VITE_ORAHDEX_READ_ONLY === "true";
const API_BASE = (import.meta.env.VITE_API_BASE ?? "").trim() || "/api";
const PREVIEW_GATEWAY_HOST = "orahdex-preview-market-data.orahdex.workers.dev";
const KRAKEN_PUBLIC_API = "https://api.kraken.com";
const KRAKEN_PUBLIC_PATHS = new Set([
  "/0/public/AssetPairs", "/0/public/Ticker", "/0/public/OHLC",
  "/0/public/Trades",
]);

const PUBLIC_API_PATHS = [
  /^\/api\/(?:health|healthz|ping)$/,
  /^\/api\/markets(?:\/count|\/search|\/catalog)?$/,
  /^\/api\/markets\/[^/]+(?:\/(?:ticker|history|candles|trades))?$/,
  /^\/api\/tokens\/logo\/[^/]+$/,
];
const BLOCKED_CREDENTIAL_HEADERS = new Set([
  "authorization", "cookie", "x-api-key", "x-admin-token", "x-wallet-auth-signature",
]);
const WALLET_ACTION = /\b(connect|wallet|sign|approve|send|withdraw|deposit|payment|pay|import|create wallet|reveal|backup|seed phrase|mnemonic|private key|transfer|export)\b/;
const FINANCIAL_ACTION = /\b(buy|sell|swap|order|stake|claim|bridge|cancel order|cancel offer|place|execute|confirm|predict|bet|long|short|up|down|post trade|create direct trade|accept trade|fill trade|add liquidity|remove liquidity|create pool)\b/;

function isPreviewPublicRead(url: URL): boolean {
  const apiBase = new URL(API_BASE, window.location.origin);
  const basePath = apiBase.pathname.replace(/\/$/, "");
  const normalizeApiPath = (pathname: string) => pathname.startsWith(basePath)
    ? `/api${pathname.slice(basePath.length)}`
    : pathname;
  if (url.origin !== apiBase.origin) {
    if (url.origin === window.location.origin && /^\/api(?:\/|$)/.test(url.pathname)) {
      return PUBLIC_API_PATHS.some(pattern => pattern.test(normalizeApiPath(url.pathname))) &&
        !/\/orderbook(?:\/|$)/i.test(url.pathname);
    }
    return url.origin === KRAKEN_PUBLIC_API && KRAKEN_PUBLIC_PATHS.has(url.pathname);
  }
  const path = normalizeApiPath(url.pathname);
  return PUBLIC_API_PATHS.some(pattern => pattern.test(path)) &&
    !/\/orderbook(?:\/|$)/i.test(path);
}

function blockedResponse(): Response {
  return Response.json({
    error: "This independent preview is read-only. Wallet authorization, signing and financial actions are disabled.",
    code: "READ_ONLY_PREVIEW",
  }, { status: 403, headers: { "Cache-Control": "no-store" } });
}

let installed = false;

/** Browser-side guard complements the Cloudflare Worker and Termux API allowlists. */
export function installReadOnlyPreviewGuards(): void {
  if (!READ_ONLY_PREVIEW || installed || typeof window === "undefined") return;
  installed = true;
  document.body.dataset.orahdexPreview = "readonly";

  const originalFetch = window.fetch.bind(window);
  const injectedEthereum = (window as Window & { ethereum?: { [key: string]: unknown } }).ethereum;
  if (injectedEthereum && typeof injectedEthereum.request === "function") {
    const rejectWalletRequest = () => Promise.reject(
      Object.assign(new Error("Wallet requests are disabled in this read-only preview."), { code: 4100 }),
    );
    for (const method of ["request", "send", "sendAsync", "enable"]) {
      try {
        Object.defineProperty(injectedEthereum, method, {
          configurable: true,
          writable: true,
          value: rejectWalletRequest,
        });
      } catch {
        try { injectedEthereum[method] = rejectWalletRequest; } catch { /* The app has no wallet connector in preview mode. */ }
      }
    }
  }
  window.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const requestUrl = input instanceof Request ? input.url : String(input);
    const url = routePreviewApiRequest(requestUrl, API_BASE, window.location.origin);
    const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    const outgoingHeaders = new Headers(input instanceof Request ? input.headers : undefined);
    new Headers(init?.headers).forEach((value, name) => outgoingHeaders.set(name, value));
    if ((method !== "GET" && method !== "HEAD") ||
        [...BLOCKED_CREDENTIAL_HEADERS].some(name => outgoingHeaders.has(name)) ||
        !isPreviewPublicRead(url)) {
      return Promise.resolve(blockedResponse());
    }
    const configuredApi = new URL(API_BASE, window.location.origin);
    if (url.origin === configuredApi.origin && configuredApi.hostname === PREVIEW_GATEWAY_HOST) {
      if (url.pathname === "/api/ping") {
        return Promise.resolve(new Response(null, { status: 204 }));
      }
      if (["/api/health", "/api/healthz"].includes(url.pathname)) {
        return originalFetch(`${KRAKEN_PUBLIC_API}/0/public/AssetPairs?pair=XBTUSD`, {
          method: "GET", mode: "cors", credentials: "omit",
          headers: { Accept: "application/json" },
          signal: AbortSignal.timeout(8_000),
        }).then(async response => {
          if (!response.ok) throw new Error(`HTTP ${response.status}`);
          const provider = await response.json();
          if (provider?.error?.length || !Object.keys(provider?.result ?? {}).length) {
            throw new Error("Kraken returned no health-check market");
          }
          return Response.json({
            status: "ok", service: "orahdex-public-market-preview", readOnly: true,
            database: "not used for static market preview",
            sources: { spot: "Kraken public spot market data", futures: "not provided by this preview" },
            timestamp: new Date().toISOString(),
          }, { headers: { "X-Market-Source": "kraken-public-health-check" } });
        }).catch(() => Response.json({
          status: "degraded", readOnly: true,
          marketData: { status: "unavailable", source: "Kraken public spot market data" },
        }, { status: 503, headers: { "Cache-Control": "no-store" } }));
      }
      const internalRequest = new Request(url, {
        method,
        headers: { Accept: "application/json" },
        signal: init?.signal ?? (input instanceof Request ? input.signal : undefined),
      });
      return import("../../../github-market-gateway/worker.mjs").then(({ handleRequest }) =>
        handleRequest(internalRequest, (providerInput, providerInit) =>
          originalFetch(providerInput, {
            ...providerInit,
            mode: "cors",
            credentials: "omit",
            redirect: "error",
          }),
        ),
      );
    }
    const safeInput = input instanceof Request ? new Request(url, input) : url;
    return originalFetch(safeInput, {
      ...init,
      headers: outgoingHeaders,
      credentials: "omit",
    });
  }) as typeof window.fetch;

  const originalOpen = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (method: string, url: string | URL, ...rest: unknown[]) {
    const resolved = routePreviewApiRequest(String(url), API_BASE, window.location.origin);
    if (!["GET", "HEAD"].includes(method.toUpperCase()) || !isPreviewPublicRead(resolved)) {
      throw new DOMException("Read-only preview request blocked", "SecurityError");
    }
    this.withCredentials = false;
    return (originalOpen as (...args: unknown[]) => void).call(this, method, resolved.toString(), ...rest);
  };
  const originalSetHeader = XMLHttpRequest.prototype.setRequestHeader;
  XMLHttpRequest.prototype.setRequestHeader = function (name: string, value: string) {
    if (BLOCKED_CREDENTIAL_HEADERS.has(name.toLowerCase())) {
      throw new DOMException("Credentials are disabled in the read-only preview", "SecurityError");
    }
    return originalSetHeader.call(this, name, value);
  };

  const NativeWebSocket = window.WebSocket;
  window.WebSocket = new Proxy(NativeWebSocket, {
    construct(target, args) {
      const socketUrl = new URL(String(args[0]), window.location.href);
      if (socketUrl.origin !== window.location.origin) {
        throw new DOMException("External real-time connections are disabled in the read-only preview", "SecurityError");
      }
      return Reflect.construct(target, args);
    },
  });

  if (navigator.sendBeacon) {
    navigator.sendBeacon = () => false;
  }

  const isNavigation = (element: Element) =>
    element.closest("a[href], nav button, [role='tablist'] button, [role='tablist'] [role='tab']");
  const onClick = (event: Event) => {
    const target = event.target instanceof Element ? event.target : null;
    if (!target) return;
    const control = target.closest("button, [role='button'], a[role='button'], input[type='submit'], input[type='button']");
    if (!control) return;
    const label = [
      control.textContent,
      control.getAttribute("aria-label"),
      control.getAttribute("title"),
      control.getAttribute("data-testid"),
    ].filter(Boolean).join(" ").toLowerCase();
    const navigation = !!isNavigation(control);
    if (WALLET_ACTION.test(label) || (!navigation && FINANCIAL_ACTION.test(label))) {
      event.preventDefault();
      event.stopImmediatePropagation();
    }
  };
  const onSubmit = (event: Event) => {
    const form = event.target instanceof HTMLFormElement ? event.target : null;
    if (form?.method.toUpperCase() === "GET") return;
    event.preventDefault();
    event.stopImmediatePropagation();
  };
  document.addEventListener("click", onClick, true);
  document.addEventListener("submit", onSubmit, true);
  document.addEventListener("keydown", event => {
    if (event instanceof KeyboardEvent && (event.key === "Enter" || event.key === " ")) {
      const target = event.target instanceof Element ? event.target : null;
      if (!target) return;
      const control = target.closest("button, [role='button'], input[type='submit']");
      if (!control) return;
      const label = `${control.textContent ?? ""} ${control.getAttribute("aria-label") ?? ""}`.toLowerCase();
      const navigation = !!isNavigation(control);
      if (WALLET_ACTION.test(label) || (!navigation && FINANCIAL_ACTION.test(label))) {
        event.preventDefault();
        event.stopImmediatePropagation();
      }
    }
  }, true);

  const markUnavailableActions = () => {
    document.querySelectorAll<HTMLElement>("button, [role='button'], a[role='button'], input[type='submit'], input[type='button']")
      .forEach(control => {
        const label = [
          control.textContent,
          control.getAttribute("aria-label"),
          control.getAttribute("title"),
        ].filter(Boolean).join(" ").toLowerCase();
        const isNavigationControl = !!control.closest("nav, [role='tablist']");
        const walletOrTransactionAction =
          WALLET_ACTION.test(label) ||
          (!isNavigationControl && FINANCIAL_ACTION.test(label)) ||
          (control instanceof HTMLButtonElement && control.type === "submit" &&
            control.closest("form")?.method.toUpperCase() !== "GET");
        if (!walletOrTransactionAction || control.matches("a[href]:not([role='button'])")) return;
        control.setAttribute("aria-disabled", "true");
        control.setAttribute("title", "Disabled in the read-only preview");
        if ("disabled" in control) (control as HTMLButtonElement).disabled = true;
      });
  };
  markUnavailableActions();
  new MutationObserver(markUnavailableActions).observe(document.documentElement, {
    childList: true,
    subtree: true,
  });
}
