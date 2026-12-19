/**
 * socialMutationAuth.ts — signed single-use challenge gate for social
 * mutations (follow, post, like, comment, follow-official).
 *
 * These routes previously trusted a body-supplied actor address, allowing
 * creator impersonation, count manipulation, and priced mint posts under a
 * victim's address. The actor must now sign a server-issued challenge that
 * binds the action and a canonical context (target + payload essentials)
 * recomputed server-side from the mutation request itself.
 *
 * Flow: POST /api/social/challenge { address, action, context } returns
 * { nonce, message }; the wallet signs `message`; the mutation request
 * carries the same fields plus { nonce, signature }.
 * Non-EVM actors have no signed flow here and fail closed.
 */
import {
  issueSocialMutationChallenge,
  verifySocialMutationSignature,
  type SocialMutationAction,
} from "./walletAuth.js";

export type { SocialMutationAction };

const ACTIONS = new Set<string>(["follow", "post", "like", "comment", "follow-official", "nft-ai-generate"]);
const EVM_RE = /^0x[0-9a-fA-F]{40}$/;

export function isSocialMutationAction(v: unknown): v is SocialMutationAction {
  return typeof v === "string" && ACTIONS.has(v);
}

/** Challenge issuance handler body shared by the social routers. */
export function handleSocialChallenge(req: any, res: any): void {
  const address = req.body?.address;
  const action = req.body?.action;
  const context = req.body?.context;
  if (typeof address !== "string" || !EVM_RE.test(address)) {
    res.status(400).json({ error: "address must be an EVM (0x…) address", code: "UNSUPPORTED_WALLET_FORMAT" });
    return;
  }
  if (!isSocialMutationAction(action)) {
    res.status(400).json({ error: "action must be follow, post, like, comment, follow-official, or nft-ai-generate" });
    return;
  }
  if (context === null || typeof context !== "object" || Array.isArray(context)) {
    res.status(400).json({ error: "context object required" });
    return;
  }
  res.json(issueSocialMutationChallenge({ walletAddress: address, action, context }));
}

/**
 * Gate a social mutation. `context` must be recomputed by the handler from
 * the actual mutation fields, never taken from a client-supplied context
 * blob, so a signature cannot be replayed onto a different target/payload.
 */
export function requireSocialMutationAuth(
  req: any,
  res: any,
  actor: unknown,
  action: SocialMutationAction,
  context: unknown,
): boolean {
  if (typeof actor !== "string" || !EVM_RE.test(actor)) {
    res.status(403).json({
      error: "Social mutations require a signed EVM challenge; non-EVM actors are not supported yet.",
      code: "UNSUPPORTED_WALLET_FORMAT",
    });
    return false;
  }
  const nonce = req.body?.nonce;
  const signature = req.body?.signature;
  if (typeof nonce !== "string" || typeof signature !== "string") {
    res.status(401).json({ error: "Signed challenge required. Call POST /api/social/challenge first." });
    return false;
  }
  try {
    verifySocialMutationSignature({ walletAddress: actor, nonce, signature, action, context });
    return true;
  } catch (e: any) {
    res.status(401).json({ error: e?.message ?? "Invalid signature" });
    return false;
  }
}
