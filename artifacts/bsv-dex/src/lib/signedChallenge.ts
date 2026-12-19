/**
 * signedChallenge.ts — frontend wiring for the backend's signed
 * single-use challenges (PR #80/#86 contracts).
 *
 * Backend gates and the context each one recomputes server-side from the
 * mutation request (the client-supplied challenge context must match it
 * exactly, or verification fails with a context mismatch):
 *
 *  - POST /api/social/challenge { address, action, context }
 *      follow          { follower, following }            (both lowercased)
 *      post            socialPostContext() — every stored field, image and
 *                      description bound by SHA-256 + length
 *      like            { postId }
 *      comment         { postId, content, display_name }  (display_name trimmed)
 *      follow-official { address }                        (trimmed, lowercased)
 *  - POST /api/social/creators/:address/challenge { action: "update"|"delete" }
 *  - POST /api/social/trade/challenge
 *      { walletAddress, creator, side, amount, asset } — amount is the exact
 *      string the trade handler derives via String(bsv_amount|token_amount),
 *      asset uppercased.
 *  - POST /api/liquidity/challenge
 *      { walletAddress, action: "add", poolId, assetA, assetB, amountA, amountB }
 *      poolId is the SORTED asset pair; assetA/assetB order and the amount
 *      strings must be identical in the challenge and the add request.
 *
 * Non-EVM / custodial actors have no signed flow on the backend and fail
 * closed there (401/403). The helpers here fail closed client-side first,
 * with an honest message, instead of firing a request that cannot succeed.
 *
 * This module is pure / dependency-injected (fetch + sign are parameters)
 * so it can be unit-tested with `node --test`. Callers pass a signer bound
 * to the connected wallet (see signWalletMessage in tradeAuth.ts).
 */

export type SocialChallengeAction =
  | "follow" | "post" | "like" | "comment" | "follow-official"
  | "social-mint" | "nft-list" | "nft-cancel-listing" | "nft-bid"
  | "nft-buy" | "nft-accept-bid";

export type SignMessageFn = (address: string, message: string) => Promise<string>;

export interface ChallengeDeps {
  /** API base including the `/api` suffix, no trailing slash. */
  apiBase: string;
  sign: SignMessageFn;
  fetchFn?: typeof fetch;
}

export interface SignedChallenge {
  nonce: string;
  signature: string;
}

const EVM_RE = /^0x[0-9a-fA-F]{40}$/;

export function isEvmAddress(address: string | null | undefined): address is string {
  return !!address && EVM_RE.test(address);
}

/** Honest copy for actors the backend cannot authenticate by signature. */
export function unsupportedWalletMessage(actionLabel: string): string {
  return `${actionLabel} requires a signed EVM wallet challenge. ` +
    "Non-EVM and custodial wallets are not supported for this yet — " +
    "connect an EVM wallet (or your Orah wallet) and try again.";
}

export class SignedChallengeError extends Error {
  code: string;
  constructor(message: string, code: string) {
    super(message);
    this.name = "SignedChallengeError";
    this.code = code;
  }
}

/** Throw a fail-closed error unless `address` can sign EVM challenges. */
export function assertEvmActor(
  address: string | null | undefined,
  actionLabel: string,
): asserts address is string {
  if (!isEvmAddress(address)) {
    throw new SignedChallengeError(
      unsupportedWalletMessage(actionLabel),
      "UNSUPPORTED_WALLET_FORMAT",
    );
  }
}

function isRejection(err: any): boolean {
  const text = String(err?.message ?? "").toLowerCase();
  return err?.code === 4001 || err?.code === "ACTION_REJECTED" ||
    text.includes("rejected") || text.includes("denied") || text.includes("cancel");
}

/**
 * POST a challenge request, sign the returned message, and return the
 * { nonce, signature } pair the mutation request must carry.
 */
async function requestAndSign(
  deps: ChallengeDeps,
  path: string,
  body: Record<string, unknown>,
  signerAddress: string,
  actionLabel: string,
): Promise<SignedChallenge> {
  const fetchFn = deps.fetchFn ?? fetch;
  const res = await fetchFn(`${deps.apiBase.replace(/\/$/, "")}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const challenge = await res.json().catch(() => ({} as any));
  if (!res.ok || typeof challenge?.nonce !== "string" || typeof challenge?.message !== "string") {
    throw new SignedChallengeError(
      challenge?.error ?? `Failed to obtain signing challenge for ${actionLabel.toLowerCase()}.`,
      challenge?.code ?? "CHALLENGE_FAILED",
    );
  }
  let signature: string;
  try {
    signature = await deps.sign(signerAddress, challenge.message);
  } catch (err: any) {
    if (isRejection(err)) {
      throw new SignedChallengeError(
        `Signature rejected — ${actionLabel.toLowerCase()} cancelled.`,
        "SIGNATURE_REJECTED",
      );
    }
    throw err;
  }
  if (typeof signature !== "string" || !signature) {
    throw new SignedChallengeError(
      "Wallet did not return a signature.", "SIGNATURE_FAILED",
    );
  }
  return { nonce: challenge.nonce, signature };
}

/* ── Social mutation contexts (mirror the backend recomputation) ────────── */

export function buildFollowContext(follower: string, following: string) {
  return { follower: follower.toLowerCase(), following: following.toLowerCase() };
}

export function buildLikeContext(postId: string) {
  return { postId };
}

export function buildCommentContext(params: {
  postId: string;
  content: string;
  display_name?: string | null;
}) {
  return {
    postId: params.postId,
    content: params.content,
    display_name: typeof params.display_name === "string"
      ? params.display_name.trim()
      : null,
  };
}

export function buildFollowOfficialContext(address: string) {
  return { address: address.trim().toLowerCase() };
}

export interface SocialPostFields {
  creator: string;
  creator_name?: string | null;
  title: string;
  description?: string | null;
  image_url?: string | null;
  mint_price?: string | number | null;
  mint_currency?: string;
  category?: string;
  max_supply?: number | null;
  tags?: string[] | null;
  chain?: string;
}

// Mirrors SUPPORTED_CHAINS in routes/socialNft.ts: anything else is stored
// (and signed) as "BSV".
const SUPPORTED_POST_CHAINS = new Set(
  ["BSV", "ETH", "BASE", "BNB", "MATIC", "ARB", "OP", "SOL", "BTC", "BCH"],
);

/**
 * Canonical signed context for POST /social/posts — a field-for-field
 * mirror of the backend's socialPostContext() after its own normalization
 * (defaults for mint_currency/category/chain, image_url trimmed with
 * empty → null, mint_price stringified). Pass the exact field values the
 * mutation body will carry.
 */
export function buildPostContext(fields: SocialPostFields) {
  const description = typeof fields.description === "string" ? fields.description : "";
  const rawImage = typeof fields.image_url === "string" ? fields.image_url.trim() : "";
  const chain = typeof fields.chain === "string" &&
      SUPPORTED_POST_CHAINS.has(fields.chain.toUpperCase())
    ? fields.chain.toUpperCase()
    : "BSV";
  return {
    creator: String(fields.creator ?? "").toLowerCase(),
    creator_name: fields.creator_name ?? null,
    title: fields.title ?? null,
    description_sha256: sha256Hex(description),
    description_length: description.length,
    image_url_sha256: rawImage ? sha256Hex(rawImage) : null,
    image_url_length: rawImage.length,
    mint_price: String(fields.mint_price ?? "0"),
    mint_currency: fields.mint_currency ?? "BSV",
    chain,
    max_supply: fields.max_supply ?? null,
    category: fields.category ?? "art",
    tags: Array.isArray(fields.tags) ? fields.tags.map(String) : null,
  };
}

export async function signSocialMutation(
  deps: ChallengeDeps,
  params: {
    address: string | null | undefined;
    action: SocialChallengeAction;
    context: Record<string, unknown>;
    actionLabel: string;
  },
): Promise<SignedChallenge> {
  assertEvmActor(params.address, params.actionLabel);
  return requestAndSign(
    deps,
    "/social/challenge",
    { address: params.address, action: params.action, context: params.context },
    params.address,
    params.actionLabel,
  );
}

/* ── NFT mint / marketplace contexts (re-audit 15 B1) ───────────────────── */
// Field-for-field mirrors of the backend recomputation in
// routes/socialNft.ts (social-mint) and routes/nft.ts (nft-*). Prices must
// be the exact strings the API returned for the post/listing — the backend
// recomputes from its stored row, so reformatting ("0.010" vs "0.01")
// would mismatch and fail after payment.

export function buildSocialMintContext(params: {
  postId: string;
  minter: string;
  txHash?: string | null;
  mintPrice: string | number;
  mintCurrency: string;
  chain: string;
}) {
  const isPaid = parseFloat(String(params.mintPrice)) > 0;
  return {
    postId: params.postId,
    minter: params.minter.toLowerCase(),
    tx_hash: isPaid && params.txHash ? params.txHash.toLowerCase() : null,
    mint_price: String(params.mintPrice),
    mint_currency: params.mintCurrency,
    chain: params.chain,
  };
}

export function buildNftListContext(params: {
  seller: string; nftId: string; collectionId?: string | null;
  chain: string; price: string; currency: string;
}) {
  return {
    seller: params.seller.toLowerCase(),
    nftId: params.nftId,
    collectionId: params.collectionId ?? "uncategorized",
    chain: params.chain.toUpperCase(),
    price: String(params.price),
    currency: params.currency.toUpperCase(),
  };
}

export function buildNftCancelListingContext(params: { seller: string; listingId: string }) {
  return { seller: params.seller.toLowerCase(), listingId: params.listingId };
}

export function buildNftBidContext(params: {
  bidder: string; nftId: string; collectionId?: string | null;
  chain: string; price: string; currency: string;
}) {
  return {
    bidder: params.bidder.toLowerCase(),
    nftId: params.nftId,
    collectionId: params.collectionId ?? null,
    chain: params.chain.toUpperCase(),
    price: String(params.price),
    currency: params.currency.toUpperCase(),
  };
}

export function buildNftBuyContext(params: {
  buyer: string; listingId: string; nftId: string; seller: string;
  price: string; currency: string; chain: string; txHash: string;
}) {
  return {
    buyer: params.buyer.toLowerCase(),
    listingId: params.listingId,
    nftId: params.nftId,
    seller: params.seller.toLowerCase(),
    price: String(params.price),
    currency: params.currency,
    chain: params.chain,
    tx_hash: params.txHash.toLowerCase(),
  };
}

export function buildNftAcceptBidContext(params: {
  seller: string; bidId: string; nftId: string; bidder: string;
  price: string; currency: string; chain: string; txHash: string;
}) {
  return {
    seller: params.seller.toLowerCase(),
    bidId: params.bidId,
    nftId: params.nftId,
    bidder: params.bidder.toLowerCase(),
    price: String(params.price),
    currency: params.currency,
    chain: params.chain,
    tx_hash: params.txHash.toLowerCase(),
  };
}

/* ── Paid mint / buy support matrix ─────────────────────────────────────── */
// The backend verifies only native-currency EVM payments (sender, recipient,
// value, chainId, freshness, single-use claim). Anything else fails closed
// there — so the UI must refuse BEFORE taking payment, never after (B1).

export const NFT_EVM_CHAIN_IDS: Record<string, number> = {
  ETH: 1, BASE: 8453, ARB: 42161, OP: 10, BNB: 56, MATIC: 137, POL: 137, AVAX: 43114,
};

export const NFT_NATIVE_CURRENCY: Record<string, string> = {
  ETH: "ETH", BASE: "ETH", ARB: "ETH", OP: "ETH",
  BNB: "BNB", MATIC: "MATIC", POL: "MATIC", AVAX: "AVAX",
};

/**
 * NFT01 hard disable (mirror of backend PAID_NFT_DISABLED, no env
 * re-enable): new paid mints/listings/bids/buys must not start in the UI
 * until settlement is atomic with a verified on-chain registry.
 * Recovery retry of an already-paid tx remains available.
 */
export const PAID_NFT_DISABLED = true;
export const PAID_NFT_DISABLED_REASON =
  "Paid minting and marketplace trading are disabled until settlement is atomic and backed by a verified on-chain asset registry. No payment will be taken.";

/** Confirmations the backend requires before claiming a payment.
 *  Counted as head - txBlock + 1 on both sides (NFT06). */
export const NFT_REQUIRED_CONFIRMATIONS: Record<string, number> = {
  ETH: 6, BASE: 12, ARB: 12, OP: 12, BNB: 15, MATIC: 30, POL: 30, AVAX: 6,
};

export function requiredConfirmations(chain: string | null | undefined): number {
  return NFT_REQUIRED_CONFIRMATIONS[String(chain ?? "").toUpperCase()] ?? 6;
}

export interface PaidNftSupport {
  ok: boolean;
  chainId?: number;
  nativeCurrency?: string;
  reason?: string;
}

/** Can a paid mint/buy on this chain+currency be verified by the backend? */
export function paidNftSupport(chain: string | null | undefined, currency: string | null | undefined): PaidNftSupport {
  const c = String(chain ?? "").toUpperCase();
  const cur = String(currency ?? "").toUpperCase();
  const chainId = NFT_EVM_CHAIN_IDS[c];
  const native = NFT_NATIVE_CURRENCY[c];
  if (!chainId || !native) {
    return {
      ok: false,
      reason: `Paid mints/purchases on ${c || "this chain"} are not supported yet — ` +
        "payment cannot be verified, so no payment will be taken. " +
        "Only native-currency EVM chains (ETH, BASE, ARB, OP, BNB, MATIC, AVAX) are supported.",
    };
  }
  if (cur !== native) {
    return {
      ok: false,
      reason: `Only native ${native} payments on ${c} can be verified; ${cur || "this currency"} ` +
        "payments are not supported, so no payment will be taken.",
    };
  }
  return { ok: true, chainId, nativeCurrency: native };
}

/** Exact decimal-string → wei. Null when malformed or >18dp (never float). */
export function decimalToWeiExact(value: string | number): bigint | null {
  const text = typeof value === "number" ? String(value) : String(value ?? "").trim();
  const m = /^(\d+)(?:\.(\d{1,18}))?$/.exec(text);
  if (!m) return null;
  const frac = (m[2] ?? "").padEnd(18, "0");
  return BigInt(m[1]) * 10n ** 18n + BigInt(frac || "0");
}

/**
 * B2 mirror: seeded demo / social-post listings have no deliverable asset.
 * The UI must not offer Buy/Bid/List for them (backend refuses too).
 */
export function undeliverableListingReason(listing: {
  id?: string; nftId?: string; collectionId?: string; seller?: string;
} | null | undefined): string | null {
  if (!listing) return "Listing unavailable.";
  if (listing.collectionId === "social-posts") {
    return "Social-post listings are disabled: a post has no transferable NFT record, so a sale cannot deliver anything to the buyer. No payment will be taken.";
  }
  const mockCollections = new Set([
    "col-bayc", "col-punk", "col-azuki", "col-milady",
    "col-ordinals", "col-keeperrelic", "col-pudgy", "col-clonex",
  ]);
  if (
    (listing.nftId ?? "").startsWith("nft-col-") ||
    (listing.id ?? "").startsWith("lst-nft-col-") ||
    mockCollections.has(listing.collectionId ?? "") ||
    /^0x0{38}0[1-9a-cA-C]$/.test(listing.seller ?? "")
  ) {
    return "This is a seeded demo listing with no real asset behind it; it cannot be bought or sold. No payment will be taken.";
  }
  return null;
}

/* ── Creator profile update/delete ──────────────────────────────────────── */

export interface CreatorProfileFields {
  username?: string | null;
  bio?: string | null;
  avatar_url?: string | null;
  cover_url?: string | null;
  website?: string | null;
  twitter?: string | null;
  instagram?: string | null;
}

export const CREATOR_PROFILE_FIELD_KEYS = [
  "username", "bio", "avatar_url", "cover_url", "website", "twitter", "instagram",
] as const;

/**
 * Canonical signed context for a profile update — field-for-field mirror
 * of creatorProfileUpdateContext() in the api-server. Absent (leave
 * alone), null/"" (explicit clear) and values (SHA-256 + length) are
 * distinguished exactly as the update handler treats them. Pass the exact
 * field object the update request body will carry.
 */
export function buildCreatorProfileContext(fields: CreatorProfileFields) {
  const context: Record<string, unknown> = {};
  for (const key of CREATOR_PROFILE_FIELD_KEYS) {
    const v = fields?.[key];
    if (v === undefined) context[key] = "absent";
    else if (v === null || v === "") context[key] = null;
    else context[key] = { sha256: sha256Hex(String(v)), length: String(v).length };
  }
  return context;
}

export async function signCreatorProfileAction(
  deps: ChallengeDeps,
  params: {
    address: string | null | undefined;
    action: "update" | "delete";
    actionLabel: string;
    /** Exact fields the update body will carry — required for update (B4). */
    fields?: CreatorProfileFields;
    /** Delete confirmation the delete body will carry. */
    confirm?: string;
  },
): Promise<SignedChallenge> {
  assertEvmActor(params.address, params.actionLabel);
  if (params.action === "update" && !params.fields) {
    throw new SignedChallengeError(
      "Profile update fields are required to sign the challenge.",
      "PROFILE_FIELDS_REQUIRED",
    );
  }
  return requestAndSign(
    deps,
    `/social/creators/${encodeURIComponent(params.address)}/challenge`,
    params.action === "update"
      // NFT09: only hash+length bindings leave the device for the
      // challenge — never the raw avatar/cover image data.
      ? { action: params.action, context: buildCreatorProfileContext(params.fields!) }
      : { action: params.action, confirm: params.confirm ?? null },
    params.address,
    params.actionLabel,
  );
}

/* ── Creator-coin trade ─────────────────────────────────────────────────── */

export interface CreatorTradeParams {
  walletAddress: string | null | undefined;
  creator: string;
  side: "buy" | "sell";
  /** Raw input amount; normalized to the string the trade handler derives. */
  amount: string | number;
  asset: string;
}

/**
 * The trade handler verifies amount === String(bsv_amount | token_amount)
 * where the body carries a JSON number, so the challenge amount must be
 * that number's canonical string form ("0.010" signed ≠ "0.01" verified).
 */
export function normalizeTradeAmount(amount: string | number): string {
  return String(Number(amount));
}

export function buildTradeChallengeBody(params: CreatorTradeParams) {
  return {
    walletAddress: params.walletAddress,
    creator: params.creator,
    side: params.side,
    amount: normalizeTradeAmount(params.amount),
    asset: String(params.asset ?? "BSV").toUpperCase(),
  };
}

export async function signCreatorTrade(
  deps: ChallengeDeps,
  params: CreatorTradeParams,
): Promise<SignedChallenge> {
  assertEvmActor(params.walletAddress, "Creator-coin trading");
  return requestAndSign(
    deps,
    "/social/trade/challenge",
    buildTradeChallengeBody(params),
    params.walletAddress,
    "Creator-coin trading",
  );
}

/* ── Liquidity add (ordered assetA/assetB) ──────────────────────────────── */

export interface LiquidityAddParams {
  walletAddress: string | null | undefined;
  assetA: string;
  assetB: string;
  amountA: string | number;
  amountB: string | number;
}

/** Sorted pair id the backend derives from assetA/assetB. */
export function liquidityPoolId(assetA: string, assetB: string): string {
  return [assetA.toUpperCase(), assetB.toUpperCase()].sort().join("-");
}

/**
 * Challenge body for a liquidity add. Asset order is preserved exactly as
 * given (amountA belongs to assetA); only poolId is sorted. Amounts are
 * stringified once here and the same strings must go in the add request —
 * the backend normalizes both sides identically, so identical raw strings
 * always verify, differently formatted ones may not.
 */
export function buildLiquidityAddChallengeBody(params: LiquidityAddParams) {
  const assetA = String(params.assetA).toUpperCase();
  const assetB = String(params.assetB).toUpperCase();
  return {
    walletAddress: params.walletAddress,
    action: "add" as const,
    poolId: liquidityPoolId(assetA, assetB),
    assetA,
    assetB,
    amountA: String(params.amountA),
    amountB: String(params.amountB),
  };
}

/** Mutation body for POST /liquidity, carrying the signed challenge. */
export function buildLiquidityAddBody(
  params: LiquidityAddParams,
  signed: SignedChallenge,
) {
  const challenge = buildLiquidityAddChallengeBody(params);
  return {
    walletAddress: challenge.walletAddress,
    assetA: challenge.assetA,
    assetB: challenge.assetB,
    amountA: challenge.amountA,
    amountB: challenge.amountB,
    nonce: signed.nonce,
    signature: signed.signature,
  };
}

export async function signLiquidityAdd(
  deps: ChallengeDeps,
  params: LiquidityAddParams,
): Promise<SignedChallenge> {
  assertEvmActor(params.walletAddress, "Adding liquidity");
  return requestAndSign(
    deps,
    "/liquidity/challenge",
    buildLiquidityAddChallengeBody(params),
    params.walletAddress,
    "Adding liquidity",
  );
}

/* ── SHA-256 (sync, dependency-free) ────────────────────────────────────── */
// crypto.subtle is async and unavailable in insecure contexts; the post
// context needs the same hex digest the backend computes with node:crypto.

const SHA256_K = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1,
  0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
  0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
  0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147,
  0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
  0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
  0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
  0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

export function sha256Hex(input: string): string {
  const bytes = new TextEncoder().encode(input);
  const bitLength = bytes.length * 8;
  const paddedLength = (((bytes.length + 9 + 63) >> 6) << 6);
  const padded = new Uint8Array(paddedLength);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  // 64-bit big-endian bit length (inputs here are far below 2^32 bits).
  view.setUint32(paddedLength - 4, bitLength >>> 0);
  view.setUint32(paddedLength - 8, Math.floor(bitLength / 0x100000000));

  let h0 = 0x6a09e667, h1 = 0xbb67ae85, h2 = 0x3c6ef372, h3 = 0xa54ff53a;
  let h4 = 0x510e527f, h5 = 0x9b05688c, h6 = 0x1f83d9ab, h7 = 0x5be0cd19;
  const w = new Uint32Array(64);
  const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n));

  for (let block = 0; block < paddedLength; block += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(block + i * 4);
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) | 0;
    }
    let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
    for (let i = 0; i < 64; i++) {
      const s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + s1 + ch + SHA256_K[i] + w[i]) | 0;
      const s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (s0 + maj) | 0;
      h = g; g = f; f = e; e = (d + temp1) | 0;
      d = c; c = b; b = a; a = (temp1 + temp2) | 0;
    }
    h0 = (h0 + a) | 0; h1 = (h1 + b) | 0; h2 = (h2 + c) | 0; h3 = (h3 + d) | 0;
    h4 = (h4 + e) | 0; h5 = (h5 + f) | 0; h6 = (h6 + g) | 0; h7 = (h7 + h) | 0;
  }
  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map((x) => (x >>> 0).toString(16).padStart(8, "0"))
    .join("");
}
