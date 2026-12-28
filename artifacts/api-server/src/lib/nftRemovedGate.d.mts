export const NFT_REMOVED_CODE: string;
export const NFT_REMOVED_ERROR: string;
export function isNftRemovedRoute(method: unknown, path: unknown, body?: unknown): boolean;
export function nftRemovedGate(): (req: any, res: any, next: () => void) => unknown;
