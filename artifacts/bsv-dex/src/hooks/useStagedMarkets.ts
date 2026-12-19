import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { API_BASE } from "@/lib/api";

const PRIORITY_LIMIT = 1000;

let priorityCache: any[] | null = null;
let priorityPromise: Promise<any[]> | null = null;

async function fetchMarkets(query: string): Promise<any[]> {
  const r = await fetch(`${API_BASE}/markets?${query}`, {
    headers: { Accept: "application/json" },
  });
  if (!r.ok) throw new Error(`markets ${r.status}`);
  return (await r.json()) as any[];
}

async function fetchPriority(): Promise<any[]> {
  if (priorityCache) return priorityCache;
  if (priorityPromise) return priorityPromise;
  priorityPromise = (async () => {
    try {
      const data = await fetchMarkets(`pricedOnly=true&compact=1&limit=${PRIORITY_LIMIT}`);
      priorityCache = data;
      return data;
    } finally {
      priorityPromise = null;
    }
  })();
  return priorityPromise;
}

/**
 * Staged markets loader — lightning edition.
 *
 * Stage 1 — `/api/markets?pricedOnly&compact&limit=1000` for first paint.
 * Stage 2 — every *priced* pair, compact fields only (~22k rows, ~2.9 MB raw
 *           / ~250 KB brotli), swapped in transparently. All tabs keep their
 *           full priced lists (A8/ETH stays on the ETH tab); unpriced rows
 *           were filtered out by every consumer anyway.
 *
 * Previously stage 2 downloaded the full 67,715-row catalogue (22 MB JSON)
 * every 30 s and re-parsed it on the phone — that hung /markets. Responses
 * are now browser/CDN-cacheable (max-age=15 + ETag), so refetches are
 * mostly 304s. Search/catalog still reach unpriced pairs server-side.
 */
export function useStagedMarkets(opts?: { query?: { refetchInterval?: number; staleTime?: number } }) {
  const full = useQuery({
    queryKey: ["markets", "priced-compact"],
    queryFn: () => fetchMarkets("pricedOnly=true&compact=1"),
    refetchInterval: opts?.query?.refetchInterval ?? 60_000,
    staleTime: opts?.query?.staleTime ?? 25_000,
  });
  const [priority, setPriority] = useState<any[] | null>(priorityCache);

  useEffect(() => {
    if (priorityCache) { setPriority(priorityCache); return; }
    let alive = true;
    fetchPriority().then((d) => { if (alive) setPriority(d); }).catch(() => { /* fall through to full */ });
    return () => { alive = false; };
  }, []);

  const data = (full.data && full.data.length > 0) ? full.data : (priority ?? undefined);
  return { ...full, data, isLoading: !data && full.isLoading };
}

/**
 * useMarketSearch — Debounced server-side search across the full 1.24 M pair catalog.
 *
 * Calls GET /api/markets/search?q=QUERY on every query change (debounced).
 * Returns [] when query is empty — callers can fall back to local in-memory data.
 * Spot/futures results come first; simpleswap/catalog fill the remainder.
 */
export function useMarketSearch(
  query: string,
  opts: { limit?: number; debounceMs?: number } = {},
): { results: any[]; loading: boolean; error: string | null } {
  const limit      = opts.limit      ?? 100;
  const debounceMs = opts.debounceMs ?? 300;
  const [results, setResults] = useState<any[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const q = query.trim().toUpperCase();
    setResults([]);
    setError(null);
    if (q.length < 2) { setLoading(false); return; }

    setLoading(true);
    let active = true;
    let controller: AbortController | null = null;

    const id = setTimeout(() => {
      controller = new AbortController();
      fetch(`${API_BASE}/markets/catalog?scope=all&q=${encodeURIComponent(q)}&limit=${limit}`, {
        headers: { Accept: "application/json" },
        signal: controller.signal,
      })
        .then(r => {
          if (!r.ok) throw new Error(`Market search failed (${r.status})`);
          return r.json();
        })
        .then((data: unknown) => {
          if (!active) return;
          const payload = data as { items?: unknown[] };
          if (!Array.isArray(payload?.items)) throw new Error("Invalid market search response");
          setResults(payload.items);
          setLoading(false);
        })
        .catch((err: unknown) => {
          if (active && (err as any)?.name !== "AbortError") {
            setResults([]);
            setError("Market search is unavailable. Please try again.");
            setLoading(false);
          }
        });
    }, debounceMs);

    return () => {
      active = false;
      clearTimeout(id);
      controller?.abort();
    };
  }, [query, limit, debounceMs]);

  return { results, loading, error };
}

export interface VenueCatalogPage {
  items: any[];
  total: number;
  limit: number;
  offset: number;
  hasMore: boolean;
}

const EMPTY_CATALOG_PAGE: VenueCatalogPage = {
  items: [],
  total: 0,
  limit: 100,
  offset: 0,
  hasMore: false,
};

/** Paginated all-venues browser. Never downloads the complete provider catalog. */
export function useVenueCatalog(opts: {
  query?: string;
  quote?: string;
  sources?: string[];
  limit?: number;
  offset?: number;
  enabled?: boolean;
} = {}): VenueCatalogPage & { loading: boolean; error: string | null } {
  const {
    query = "",
    quote = "",
    sources = [],
    limit = 100,
    offset = 0,
    enabled = true,
  } = opts;
  const [page, setPage] = useState<VenueCatalogPage>(EMPTY_CATALOG_PAGE);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const sourcesKey = sources.join(",");

  useEffect(() => {
    if (!enabled) {
      setLoading(false);
      return;
    }

    setPage(EMPTY_CATALOG_PAGE);
    setError(null);
    setLoading(true);
    const controller = new AbortController();
    let active = true;
    const params = new URLSearchParams({
      scope: "all",
      limit: String(limit),
      offset: String(offset),
    });
    if (query.trim()) params.set("q", query.trim().toUpperCase());
    if (quote.trim()) params.set("quote", quote.trim().toUpperCase());
    if (sourcesKey) params.set("sources", sourcesKey);

    const timer = setTimeout(() => {
      fetch(`${API_BASE}/markets/catalog?${params.toString()}`, {
        headers: { Accept: "application/json" },
        signal: controller.signal,
      })
        .then(r => {
          if (!r.ok) throw new Error(`Market catalog failed (${r.status})`);
          return r.json();
        })
        .then((data: unknown) => {
          if (!active) return;
          const d = data as Partial<VenueCatalogPage>;
          if (!Array.isArray(d.items)) throw new Error("Invalid market catalog response");
          setPage({
            items: d.items,
            total: Number(d.total) || 0,
            limit: Number(d.limit) || limit,
            offset: Number(d.offset) || 0,
            hasMore: Boolean(d.hasMore),
          });
          setLoading(false);
        })
        .catch((err: unknown) => {
          if (active && (err as any)?.name !== "AbortError") {
            setPage(EMPTY_CATALOG_PAGE);
            setError("Market catalog is unavailable. Please try again.");
            setLoading(false);
          }
        });
    }, query.trim() ? 250 : 0);

    return () => {
      active = false;
      clearTimeout(timer);
      controller.abort();
    };
  }, [query, quote, sourcesKey, limit, offset, enabled]);

  return { ...page, loading, error };
}
