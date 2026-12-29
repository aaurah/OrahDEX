export const BSV_NETWORK_INFO_TITLE: string;
export const BSV_NETWORK_INFO_BODY: string;
export const MARKET_DISCOVERY_NOTICE: string;
export function nextTrapIndex(count: number, current: number, shiftKey: boolean): number;
export function pollingInterval(baseMs: number, opts?: { active?: boolean; visible?: boolean }): number | false;
export const MARKET_PAGE_SIZE: number;
export const MARKET_MAX_RENDERED: number;
export function nextVisibleCount(current: number, total: number): number;
export function initialVisibleCount(total: number): number;
export function isAndroidDownloadAvailable(release: {
  downloadStatus?: string; apkUrl?: string | null;
  sha256?: string | null; certificateSha256?: string | null;
} | null | undefined): boolean;
export function pushModal<T>(stack: T[], token: T): T[];
export function removeModal<T>(stack: T[], token: T): T[];
export function isTopModal<T>(stack: T[], token: T): boolean;
