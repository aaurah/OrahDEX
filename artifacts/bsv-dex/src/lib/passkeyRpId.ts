const ORAHDEX_DOMAIN = "orahdex.com";

/**
 * Use one relying-party ID for the OrahDEX apex and its subdomains.
 * Preview and unrelated custom hosts stay scoped to their own exact hostname.
 */
export function getPasskeyRpId(hostname: string): string {
  const normalized = hostname.trim().toLowerCase().replace(/\.$/, "");
  if (normalized === ORAHDEX_DOMAIN || normalized.endsWith(`.${ORAHDEX_DOMAIN}`)) {
    return ORAHDEX_DOMAIN;
  }
  return normalized;
}

/** Preferred shared RP ID, then the exact host for credentials made by older builds. */
export function getPasskeyRpIdCandidates(hostname: string): string[] {
  const normalized = hostname.trim().toLowerCase().replace(/\.$/, "");
  const preferred = getPasskeyRpId(normalized);
  return preferred === normalized ? [preferred] : [preferred, normalized];
}
