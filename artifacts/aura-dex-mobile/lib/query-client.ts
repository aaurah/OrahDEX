import Constants from "expo-constants";
import { QueryClient, onlineManager } from "@tanstack/react-query";

export function getWebsiteUrl(): string {
  const configured = Constants.expoConfig?.extra?.websiteOrigin;
  const url = new URL(String(configured ?? ""));
  if (url.protocol !== "https:" || url.username || url.password) {
    throw new Error("A trusted HTTPS website origin is required.");
  }
  return url.origin;
}

export function getApiUrl(): string {
  const domain = process.env.EXPO_PUBLIC_DOMAIN;
  if (!domain) return getWebsiteUrl();
  const url = new URL(domain.includes("://") ? domain : `https://${domain}`);
  if (url.protocol !== "https:" || url.username || url.password) {
    throw new Error("The API must use HTTPS.");
  }
  return url.origin;
}

export async function apiRequest(path: string, init: RequestInit = {}): Promise<Response> {
  if (!path.startsWith("/api/")) throw new Error("Invalid API path.");
  if (!onlineManager.isOnline()) throw new Error("You are offline. Reconnect and try again.");
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 12_000);
  try {
    const response = await fetch(new URL(path, getApiUrl()).href, {
      ...init, signal: controller.signal,
      headers: { Accept: "application/json", ...init.headers },
    });
    if (!response.ok) throw new Error(`Request failed (${response.status}). Please retry.`);
    if (!(response.headers.get("content-type") ?? "").includes("application/json")) {
      throw new Error("The server returned an unexpected response.");
    }
    return response;
  } finally {
    clearTimeout(timeout);
  }
}

export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      queryFn: async ({ queryKey }) => {
        const response = await apiRequest(String(queryKey[0]));
        return response.json();
      },
      retry: 1, staleTime: 30_000, gcTime: 10 * 60_000,
      refetchOnReconnect: true, refetchOnWindowFocus: true,
    },
    // Never queue signed transactions for automatic replay after reconnect.
    mutations: { retry: false, networkMode: "always" },
  },
});
