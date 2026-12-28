export const PROBE_ROOT_PATHS: Set<string>;
export function probePathname(url: string | undefined): string;
export function isProbeRoot(method: string | undefined, url: string | undefined): boolean;
export function isReadinessPath(url: string | undefined): boolean;
export function startingBody(): string;
