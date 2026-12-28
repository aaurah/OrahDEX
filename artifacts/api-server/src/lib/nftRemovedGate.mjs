/**
 * NFT surface removed (owner decision 2026-12-29): OrahDEX focuses on
 * spot Trade + Exchange/Swap + Markets. Every /nft endpoint (marketplace
 * and AI generation) and social-post minting returns 410 NFT_REMOVED,
 * before any signature/nonce consumption or ledger/DB write.
 *
 * Data is preserved: no table, row or file is deleted by this change.
 * Two authenticated exits stay reachable so removal cannot strand a
 * prior payer/seller (both handlers still refuse every new paid action):
 *   - POST /nft/listings/:id/buy and /nft/bids/:id/accept — signed
 *     idempotent-result retrieval for an already-recorded payment only.
 *   - DELETE /nft/listings/:id — signed listing cancellation.
 * Social feed/posts themselves are not NFT surface and stay up; only
 * minting a post as an NFT is removed.
 */
import { normalizeSpotPath } from "./spotTradingFlags.mjs";

export const NFT_REMOVED_CODE = "NFT_REMOVED";
export const NFT_REMOVED_ERROR =
  "NFT features have been removed from OrahDEX. Existing records are preserved; no new NFT activity is available.";

const RECOVERY_RE = /^\/nft\/(listings|bids)\/[^/]+\/(buy|accept)$/;
const CANCEL_RE = /^\/nft\/listings\/[^/]+$/;
const SOCIAL_MINT_RE = /^\/social\/posts\/[^/]+\/mint$/;

const REMOVED_CHALLENGE_ACTIONS = new Set([
  "nft-ai-generate", "social-mint", "nft-list", "nft-bid",
]);

export function isNftRemovedRoute(method, path, body) {
  const m = String(method ?? "").toUpperCase();
  const p = normalizeSpotPath(path);
  // No challenge issuance for removed actions (exit/recovery actions
  // nft-cancel-listing / nft-buy / nft-accept-bid stay issuable).
  if (m === "POST" && p === "/social/challenge"
      && REMOVED_CHALLENGE_ACTIONS.has(String(body?.action ?? ""))) return true;
  if (p === "/social/mint-status") return true;
  if (m === "POST" && SOCIAL_MINT_RE.test(p)) return true;
  if (p !== "/nft" && !p.startsWith("/nft/")) return false;
  if (m === "POST" && RECOVERY_RE.test(p)) return false;
  if (m === "DELETE" && CANCEL_RE.test(p)) return false;
  return true;
}

export function nftRemovedGate() {
  return (req, res, next) => {
    if (!isNftRemovedRoute(req.method, req.path, req.body)) return next();
    return res.status(410).json({ error: NFT_REMOVED_ERROR, code: NFT_REMOVED_CODE });
  };
}
