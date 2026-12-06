/** GitHub Pages keeps only public pages; API-backed app flows run on the live origin. */
export function githubPreviewLiveUrl(
  hostname: string,
  pathname: string,
  basePath: string,
): string | null {
  if (hostname !== "aaurah.github.io") return null;
  const prefix = basePath.replace(/\/$/, "");
  if (prefix !== "/OrahDEX" || !pathname.startsWith(`${prefix}/`)) return null;
  const route = pathname.slice(prefix.length);
  if (["/", "/home", "/markets", "/status", "/terms", "/privacy", "/whitepaper", "/tutorials"].includes(route)) return null;
  return `https://orahdex.com${route}`;
}
