const EVM_ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const CAIP_EVM_CHAIN = /^eip155:[0-9]{1,10}$/;
const STEALTHEX_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const STEALTHEX_PATH =
  /^\/(?:range|estimate)\/[A-Za-z0-9][A-Za-z0-9._-]{0,63}\/[A-Za-z0-9][A-Za-z0-9._-]{0,63}$|^\/exchange(?:\/[A-Za-z0-9][A-Za-z0-9._-]{0,63})?$/;

export function isEvmAddress(value) {
  return typeof value === "string" && EVM_ADDRESS.test(value);
}

export function buildReownHistoryUrl(address, caipChainId, projectId) {
  if (!isEvmAddress(address) || !CAIP_EVM_CHAIN.test(String(caipChainId))) return null;
  const url = new URL(
    `/v1/account/${encodeURIComponent(address)}/history`,
    "https://rpc.walletconnect.org",
  );
  if (url.origin !== "https://rpc.walletconnect.org") return null;
  url.searchParams.set("projectId", String(projectId));
  url.searchParams.set("chainId", String(caipChainId));
  url.searchParams.set("st", "c");
  url.searchParams.set("sv", "html-wagmi-1.8.0");
  return url;
}

export function stealthExPathSegment(value) {
  const segment = String(value ?? "").trim().toLowerCase();
  return STEALTHEX_SEGMENT.test(segment) ? encodeURIComponent(segment) : null;
}

export function buildStealthExUrl(path, apiKey, extraParams) {
  if (typeof path !== "string" || !STEALTHEX_PATH.test(path)) return null;
  const url = new URL(`/api/v2${path}`, "https://api.stealthex.io");
  if (
    url.origin !== "https://api.stealthex.io" ||
    !url.pathname.startsWith("/api/v2/")
  ) {
    return null;
  }
  url.searchParams.set("api_key", String(apiKey));
  if (extraParams) {
    for (const [key, value] of Object.entries(extraParams)) {
      url.searchParams.set(key, String(value));
    }
  }
  return url;
}
