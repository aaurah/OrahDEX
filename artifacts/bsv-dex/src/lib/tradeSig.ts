import { signWalletMessage } from "@/lib/tradeAuth";
import { signCreatorTrade, type SignedChallenge } from "@/lib/signedChallenge";

const BASE = import.meta.env.BASE_URL.replace(/\/$/, "");

/**
 * Fetch + sign a creator-coin trade challenge.
 *
 * The backend requires a signed challenge from every trader and rejects
 * non-EVM traders outright (no internal/custodial exemption), so this
 * fails closed with an honest message for non-EVM actors instead of
 * sending an unsigned trade that would 400/401. EVM actors — external
 * wallets and Orah-wallet EVM addresses alike — sign via
 * signWalletMessage, the same signer the NFT AI / Create Post AI flow uses.
 * Throws if the user rejects or signing fails.
 */
export async function signCreatorTradeChallenge(params: {
  walletAddress: string;
  provider:      string | null | undefined;
  creator:       string;
  side:          "buy" | "sell";
  amount:        string;
  asset:         string;
}): Promise<SignedChallenge> {
  return signCreatorTrade(
    {
      apiBase: `${BASE}/api`,
      sign: (address, message) =>
        signWalletMessage(address, params.provider ?? undefined, message),
    },
    params,
  );
}
