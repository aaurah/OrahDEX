/**
 * deposit.ts — EVM deposit flow for OrahDEX
 *
 * GET  /deposit/address   — provision and return a user's unique deposit address
 * POST /deposit/verify    — verify an on-chain tx and credit the internal ledger
 * GET  /deposit/history   — list verified deposits for a wallet
 */

import { Router } from "express";
import { EVM_CHAINS } from "../lib/evmHtlc.js";
import {
  isDepositAlreadyCredited,
  recordAndCreditDeposit,
} from "../lib/depositAddresses.js";
import { creditAvailable } from "../lib/ledger.js";
import { pool } from "@workspace/db";
import { getOrCreateWallet } from "../lib/bsvWallet.js";
import { BSV_NET } from "../lib/bsvNetworkConfig.js";
import { issueBsvDepositChallenge, verifyBsvDepositSignature } from "../lib/walletAuth.js";
import { getBsvChainStatus } from "../lib/bsvChainMonitor.js";
import { db } from "@workspace/db";
import { platformSettingsTable } from "@workspace/db/schema";
import { eq } from "drizzle-orm";
import { spotGateDecision } from "../lib/spotTradingFlags.mjs";

const router = Router();

// Exchange-account top-ups are disabled for the wallet-to-wallet P2P model.
// Keep legacy records and pending status readable so users can still audit
// transfers made before the deposit UI was removed.
const LEGACY_DEPOSIT_READ_PATHS = new Set([
  "/deposit/history",
  "/deposit/bsv-pending",
]);

router.use((req, res, next) => {
  // This router is mounted at the API root. Do not intercept sibling routers
  // (swap providers, staking, RPC, etc.) that are mounted after it.
  const path = req.path.toLowerCase().replace(/\/+$/, "") || "/";
  if (path !== "/deposit" && !path.startsWith("/deposit/")) {
    next();
    return;
  }
  if (req.method === "GET" && LEGACY_DEPOSIT_READ_PATHS.has(path)) {
    next();
    return;
  }

  // Tranche 3B: deposit-crediting flag (default OFF) is checked first so
  // its state is observable. Turning it on does NOT resurrect these
  // removed endpoints — the 410 below still applies until a separate
  // reviewed change re-enables a verified crediting path.
  if (req.method !== "GET" && req.method !== "HEAD") {
    const spotGate = spotGateDecision("depositCrediting", process.env);
    if (!spotGate.allowed) {
      res.status(503).json({ code: spotGate.code, error: spotGate.error });
      return;
    }
  }

  res.status(410).json({
    code: "EXCHANGE_DEPOSITS_DISABLED",
    error: "Exchange-account deposits are disabled. Trade from your connected wallet instead.",
  });
});

// ── GET /deposit/address ──────────────────────────────────────────────────────
// Provisions (or returns) the user's dedicated OrahDEX deposit address.
// The address is unique per user wallet — funds sent here are credited to the
// sender's internal ledger after verification via POST /deposit/verify.

router.get("/deposit/address", async (req, res) => {
  const walletAddress = (req.query.walletAddress as string | undefined)?.trim();

  if (!walletAddress || !walletAddress.startsWith("0x")) {
    res.status(400).json({ error: "walletAddress is required (must be 0x…)" });
    return;
  }

  res.status(410).json({
    error: "Exchange deposit addresses are removed. Use direct wallet-to-wallet contract settlement (HTLC/CCTP).",
  });
});

// ── POST /deposit/verify ──────────────────────────────────────────────────────
// Verifies an on-chain transaction and credits the user's internal ledger.
//
// Body: { walletAddress, txHash, chainId? }
//
// Verification steps:
//   1. Lookup the user's deposit address
//   2. Fetch the tx from the RPC provider
//   3. Confirm tx.to === depositAddress (case-insensitive)
//   4. Ensure tx is mined (blockNumber != null)
//   5. Guard against double-credit
//   6. Credit the ledger with ETH value from tx

router.post("/deposit/verify", async (req, res) => {
  const { walletAddress, txHash } = req.body ?? {};

  if (!walletAddress || !walletAddress.startsWith("0x")) {
    res.status(400).json({ error: "walletAddress is required" });
    return;
  }
  if (!txHash || !txHash.startsWith("0x")) {
    res.status(400).json({ error: "txHash is required (must be 0x…)" });
    return;
  }

  res.status(410).json({
    error: "Exchange deposit verification is removed. Use direct wallet-to-wallet contract settlement (HTLC/CCTP).",
  });
});

// ── POST /deposit/sweep-wallet ───────────────────────────────────────────────
// Credits the on-chain native balance of a custodial hot wallet to the internal
// trading ledger.  Used when the user's own wallet address has received on-chain
// funds that haven't been credited yet (i.e. the "not tradable" on-chain balance).
//
// Body: { walletAddress, chainId? }
// Uses walletAddress as the on-chain address to read, not a separate deposit addr.

router.post("/deposit/sweep-wallet", async (req, res) => {
  const { walletAddress } = req.body ?? {};

  if (!walletAddress || !walletAddress.startsWith("0x")) {
    res.status(400).json({ error: "walletAddress is required (must be 0x…)" });
    return;
  }

  res.status(410).json({
    error: "Ledger sweep is removed for non-custodial mode. Use direct wallet-to-wallet contract settlement.",
  });
});

// ── GET /deposit/history ──────────────────────────────────────────────────────
// List the user's verified deposit history.

router.get("/deposit/history", async (req, res) => {
  const walletAddress = (req.query.walletAddress as string | undefined)?.trim();
  if (!walletAddress) {
    res.status(400).json({ error: "walletAddress is required" });
    return;
  }

  try {
    const { rows } = await pool.query<{
      tx_hash: string; chain_id: number; asset: string;
      amount: string; verified_at: string;
    }>(
      `SELECT tx_hash, chain_id, asset, amount::text, verified_at
       FROM evm_deposits_verified
       WHERE user_wallet = $1
       ORDER BY verified_at DESC
       LIMIT 50`,
      [walletAddress],
    );

    res.json({
      deposits: rows.map(r => ({
        txHash:     r.tx_hash,
        chainId:    r.chain_id,
        asset:      r.asset,
        amount:     parseFloat(r.amount),
        verifiedAt: r.verified_at,
        explorer:   EVM_CHAINS[r.chain_id]?.blockExplorer ?? "https://etherscan.io",
      })),
    });
  } catch (err) {
    req.log.error({ err }, "deposit/history: failed");
    res.status(500).json({ error: "Failed to fetch deposit history" });
  }
});

// ── GET /deposit/bitcoin-address?network=bsv|btc|bch ─────────────────────────
// Returns the exchange deposit address for BSV (and info for BTC/BCH).
// BSV uses the platform settlement wallet; BTC/BCH returns supported: false.
router.get("/deposit/bitcoin-address", async (req, res) => {
  const network = ((req.query.network as string) ?? "bsv").toLowerCase();
  const isBsvRequest = network === "bsv" || network === "bsv-test";
  const requestedTestnet = network === "bsv-test";

  if (!isBsvRequest) {
    res.json({
      network,
      supported: false,
      symbol: network.toUpperCase(),
      label: network === "btc" ? "Bitcoin" : "Bitcoin Cash",
      message: `${network.toUpperCase()} exchange deposits are coming soon. Use your personal wallet address to receive.`,
    });
    return;
  }

  if (requestedTestnet !== BSV_NET.isTestnet) {
    res.json({
      network,
      supported: false,
      symbol: "BSV",
      label: requestedTestnet ? "Bitcoin SV Testnet" : "Bitcoin SV",
      message: `This server is configured for ${BSV_NET.isTestnet ? "BSV testnet" : "BSV mainnet"} deposits only.`,
    });
    return;
  }

  try {
    const wallet = await getOrCreateWallet();
    const overrideRows = await db
      .select()
      .from(platformSettingsTable)
      .where(eq(platformSettingsTable.key, "bsv_settlement_address_override"));
    const address = overrideRows.length ? overrideRows[0].value : wallet.address;

    res.json({
      network:         "bsv",
      supported:       true,
      address,
      symbol:          "BSV",
      label:           "Bitcoin SV",
      minDeposit:      "0.001",
      explorerTx:      `${BSV_NET.explorer}/tx/`,
      explorerAddress: `${BSV_NET.explorer}/address/${address}`,
    });
  } catch (err) {
    req.log.error({ err }, "deposit/bitcoin-address: failed");
    res.status(500).json({ error: "Failed to load BSV deposit address" });
  }
});

// ── POST /deposit/bsv-verify ──────────────────────────────────────────────────
// Verifies a BSV on-chain transaction and credits the internal ledger.
// Body: { walletAddress, txHash }
router.post("/deposit/bsv-challenge", (req, res) => {
  const { walletAddress, bsvSignerAddress, txHash } = req.body ?? {};
  if (!/^0x[0-9a-fA-F]{40}$/.test(String(walletAddress ?? ""))) {
    res.status(400).json({ error: "A valid EVM credit wallet is required." });
    return;
  }
  if (
    typeof bsvSignerAddress !== "string" ||
    !BSV_NET.addressRegex.test(bsvSignerAddress) ||
    !(BSV_NET.isTestnet ? /^[mn]/ : /^1/).test(bsvSignerAddress)
  ) {
    res.status(400).json({ error: `A signable BSV ${BSV_NET.isTestnet ? "testnet" : "mainnet"} P2PKH address is required.` });
    return;
  }
  if (typeof txHash !== "string" || !/^[0-9a-fA-F]{64}$/.test(txHash)) {
    res.status(400).json({ error: "Invalid transaction hash format." });
    return;
  }
  res.json(issueBsvDepositChallenge(walletAddress, bsvSignerAddress, txHash));
});

router.post("/deposit/bsv-verify", async (req, res) => {
  const { walletAddress, txHash, bsvSignerAddress, bsvSignerSignature, network } = req.body ?? {};

  if (!walletAddress || !txHash) {
    res.status(400).json({ error: "walletAddress and txHash are required" });
    return;
  }

  if (
    network != null &&
    String(network).toLowerCase() !== (BSV_NET.isTestnet ? "bsv-test" : "bsv")
  ) {
    res.status(409).json({
      error: `This server verifies ${BSV_NET.isTestnet ? "BSV testnet" : "BSV mainnet"} deposits only.`,
    });
    return;
  }

  const isEvmCreditWallet = /^0x[0-9a-fA-F]{40}$/.test(String(walletAddress));
  if (String(walletAddress).startsWith("0x") && !isEvmCreditWallet) {
    res.status(400).json({ error: "Invalid EVM credit wallet address." });
    return;
  }
  if (!isEvmCreditWallet && (typeof walletAddress !== "string" || !BSV_NET.addressRegex.test(walletAddress))) {
    res.status(400).json({ error: `walletAddress must be a BSV ${BSV_NET.isTestnet ? "testnet" : "mainnet"} address or an EVM address.` });
    return;
  }

  // Validate txHash is a 64-character hexadecimal string to prevent SSRF
  if (!/^[0-9a-fA-F]{64}$/.test(txHash)) {
    res.status(400).json({ error: "Invalid transaction hash format. Expected 64 hexadecimal characters." });
    return;
  }

  try {
    const wallet = await getOrCreateWallet();
    const overrideRows = await db
      .select()
      .from(platformSettingsTable)
      .where(eq(platformSettingsTable.key, "bsv_settlement_address_override"));
    const depositAddress = overrideRows.length ? overrideRows[0].value : wallet.address;

    // Guard: double-credit check (use chainId=0 for BSV)
    const alreadyCredited = await isDepositAlreadyCredited(txHash, 0);
    if (alreadyCredited) {
      res.status(409).json({ error: "This transaction has already been credited" });
      return;
    }

    // Fetch tx from WhatsOnChain
    const txRes = await fetch(`${BSV_NET.wocBase}/tx/hash/${txHash}`);
    if (!txRes.ok) {
      res.status(400).json({ error: "Transaction not found on BSV chain. Please wait for confirmation and try again." });
      return;
    }

    const tx = await txRes.json() as {
      blockHeight?: number | null;
      vin?:  { addr?: string }[];
      vout?: { value: number; scriptPubKey?: { addresses?: string[] } }[];
    };

    // Require at least 1 on-chain confirmation to prevent double-spend attacks.
    if (!tx.blockHeight || tx.blockHeight <= 0) {
      res.status(400).json({ error: "Transaction is not yet confirmed. Please wait for at least 1 block confirmation and try again." });
      return;
    }

    // Verify the transaction sender matches the account owner to prevent hijacking.
    // BSV wallets: sender must match walletAddress directly.
    // EVM wallets: require bsvSignerAddress to bind the BSV sender to the EVM account.
    const expectedSender = isEvmCreditWallet ? bsvSignerAddress : walletAddress;
    if (!expectedSender) {
      res.status(401).json({
        error: "EVM wallet credits require a signed BSV deposit challenge. Request one from /deposit/bsv-challenge first.",
      });
      return;
    }
    if (
      isEvmCreditWallet &&
      (
        typeof bsvSignerAddress !== "string" ||
        !BSV_NET.addressRegex.test(bsvSignerAddress) ||
        !(BSV_NET.isTestnet ? /^[mn]/ : /^1/).test(bsvSignerAddress) ||
        typeof bsvSignerSignature !== "string"
      )
    ) {
      res.status(401).json({ error: "A valid BSV signer and signed deposit challenge are required for EVM credits." });
      return;
    }
    const senderAddresses = (tx.vin ?? [])
      .map(input => input.addr?.toLowerCase())
      .filter((address): address is string => Boolean(address));
    if (!senderAddresses.includes(expectedSender.toLowerCase())) {
      res.status(403).json({
        error: "Transaction sender does not match the expected BSV address. " +
               "Only the owner of the BSV wallet that sent this transaction may claim the deposit.",
      });
      return;
    }

    // Find output paying to deposit address
    const bsvAmount = (tx.vout ?? [])
      .filter(output => output.scriptPubKey?.addresses?.some(
        address => address.toLowerCase() === depositAddress.toLowerCase(),
      ))
      .reduce((sum, output) => sum + (Number.isFinite(output.value) ? output.value : 0), 0);

    if (bsvAmount <= 0) {
      res.status(400).json({ error: "Transaction does not send BSV to the OrahDEX deposit address. Please ensure you sent to the correct address." });
      return;
    }

    if (bsvAmount < 0.001) {
      res.status(400).json({ error: `Deposit amount ${bsvAmount} BSV is below the minimum of 0.001 BSV.` });
      return;
    }

    if (isEvmCreditWallet) {
      try {
        verifyBsvDepositSignature(walletAddress, bsvSignerAddress, txHash, bsvSignerSignature);
      } catch (authErr: any) {
        res.status(401).json({ error: authErr.message });
        return;
      }
    }

    // Atomically record the dedup row and credit the balance in one transaction.
    // If the txHash was already credited (concurrent request or retry), credited=false.
    const credited = await recordAndCreditDeposit({
      txHash,
      chainId:    0,
      userWallet: walletAddress,
      asset:      "BSV",
      amount:     String(bsvAmount),
    });
    if (!credited) {
      res.status(409).json({ error: "This transaction has already been credited" });
      return;
    }

    req.log.info({ walletAddress, txHash, bsvAmount }, "BSV deposit credited");
    res.json({ success: true, asset: "BSV", amount: bsvAmount, txHash });
  } catch (err) {
    req.log.error({ err }, "deposit/bsv-verify: failed");
    res.status(500).json({ error: "Failed to verify BSV transaction" });
  }
});

// ── GET /deposit/altchain-address ─────────────────────────────────────────────
// Generic handler for any non-EVM, non-BSV, non-SOL chain.
// Looks up platform_settings for key `{network}_deposit_address`.
// Admins configure an address by setting e.g. `xrp_deposit_address` in platform_settings.
router.get("/deposit/altchain-address", async (req, res) => {
  const network = ((req.query.network as string | undefined) ?? "").toLowerCase().trim();
  if (!network) {
    res.status(400).json({ error: "network is required" });
    return;
  }

  // Lookup table for human-readable metadata per chain
  const CHAIN_META: Record<string, { symbol: string; label: string; minDeposit: string; explorerBase: string; addrPrefix?: string }> = {
    btc:    { symbol: "BTC",   label: "Bitcoin",           minDeposit: "0.0001",  explorerBase: "https://mempool.space",       addrPrefix: "bc1…, 1…, or 3…" },
    bch:    { symbol: "BCH",   label: "Bitcoin Cash",      minDeposit: "0.001",   explorerBase: "https://explorer.bitcoin.com/bch" },
    ltc:    { symbol: "LTC",   label: "Litecoin",          minDeposit: "0.01",    explorerBase: "https://blockchair.com/litecoin" },
    doge:   { symbol: "DOGE",  label: "Dogecoin",          minDeposit: "10",      explorerBase: "https://blockchair.com/dogecoin" },
    dash:   { symbol: "DASH",  label: "Dash",              minDeposit: "0.01",    explorerBase: "https://blockchair.com/dash" },
    zec:    { symbol: "ZEC",   label: "Zcash",             minDeposit: "0.01",    explorerBase: "https://blockchair.com/zcash" },
    xmr:    { symbol: "XMR",   label: "Monero",            minDeposit: "0.01",    explorerBase: "https://xmrchain.net" },
    xrp:    { symbol: "XRP",   label: "XRP Ledger",        minDeposit: "1",       explorerBase: "https://xrpscan.com" },
    ada:    { symbol: "ADA",   label: "Cardano",           minDeposit: "2",       explorerBase: "https://cardanoscan.io" },
    dot:    { symbol: "DOT",   label: "Polkadot",          minDeposit: "0.1",     explorerBase: "https://polkadot.subscan.io" },
    cosmos: { symbol: "ATOM",  label: "Cosmos Hub",        minDeposit: "0.1",     explorerBase: "https://www.mintscan.io/cosmos" },
    xlm:    { symbol: "XLM",   label: "Stellar",           minDeposit: "1",       explorerBase: "https://stellar.expert/explorer/public" },
    near:   { symbol: "NEAR",  label: "NEAR Protocol",     minDeposit: "0.1",     explorerBase: "https://nearblocks.io" },
    algo:   { symbol: "ALGO",  label: "Algorand",          minDeposit: "1",       explorerBase: "https://algoexplorer.io" },
    tron:   { symbol: "TRX",   label: "TRON Network",      minDeposit: "1",       explorerBase: "https://tronscan.org" },
    ton:    { symbol: "TON",   label: "The Open Network",  minDeposit: "0.1",     explorerBase: "https://tonscan.org" },
    hbar:   { symbol: "HBAR",  label: "Hedera",            minDeposit: "1",       explorerBase: "https://hashscan.io" },
    vet:    { symbol: "VET",   label: "VeChain",           minDeposit: "100",     explorerBase: "https://vechainstats.com" },
    icp:    { symbol: "ICP",   label: "Internet Computer", minDeposit: "0.01",    explorerBase: "https://dashboard.internetcomputer.org" },
    fil:    { symbol: "FIL",   label: "Filecoin",          minDeposit: "0.1",     explorerBase: "https://filfox.info" },
    sui:    { symbol: "SUI",   label: "Sui Network",       minDeposit: "0.1",     explorerBase: "https://suiscan.xyz" },
    apt:    { symbol: "APT",   label: "Aptos",             minDeposit: "0.1",     explorerBase: "https://aptoscan.com" },
    kas:    { symbol: "KAS",   label: "Kaspa",             minDeposit: "10",      explorerBase: "https://explorer.kaspa.org" },
    stx:    { symbol: "STX",   label: "Stacks",            minDeposit: "1",       explorerBase: "https://explorer.stacks.co" },
    eos:    { symbol: "EOS",   label: "EOS Network",       minDeposit: "0.1",     explorerBase: "https://bloks.io" },
    egld:   { symbol: "EGLD",  label: "MultiversX",        minDeposit: "0.01",    explorerBase: "https://explorer.multiversx.com" },
  };

  const meta = CHAIN_META[network];

  try {
    const settingKey = `${network}_deposit_address`;
    const envKey = `${network.toUpperCase()}_DEPOSIT_ADDRESS`;

    const overrideRows = await db
      .select()
      .from(platformSettingsTable)
      .where(eq(platformSettingsTable.key, settingKey));

    const address = overrideRows.length
      ? overrideRows[0].value
      : (process.env[envKey] ?? null);

    if (!address) {
      res.json({
        network,
        supported: false,
        symbol:  meta?.symbol ?? network.toUpperCase(),
        label:   meta?.label  ?? network.toUpperCase(),
        message: `${meta?.symbol ?? network.toUpperCase()} exchange deposits are being set up. Please check back soon or contact support.`,
      });
      return;
    }

    res.json({
      network,
      supported:       true,
      address,
      symbol:          meta?.symbol     ?? network.toUpperCase(),
      label:           meta?.label      ?? network.toUpperCase(),
      minDeposit:      meta?.minDeposit ?? "0",
      explorerAddress: meta?.explorerBase ? `${meta.explorerBase}/address/${address}` : null,
    });
  } catch (err) {
    req.log.error({ err }, `deposit/altchain-address (${network}): failed`);
    res.status(500).json({ error: "Failed to load deposit address" });
  }
});

// ── GET /deposit/solana-address ───────────────────────────────────────────────
// Returns the platform's Solana deposit address (from platform_settings or env).
router.get("/deposit/solana-address", async (req, res) => {
  try {
    const overrideRows = await db
      .select()
      .from(platformSettingsTable)
      .where(eq(platformSettingsTable.key, "solana_deposit_address"));

    const address = overrideRows.length
      ? overrideRows[0].value
      : (process.env.SOLANA_DEPOSIT_ADDRESS ?? null);

    if (!address) {
      res.json({
        network:   "sol",
        supported: false,
        symbol:    "SOL",
        message:   "Solana exchange deposits are being configured. Please check back soon.",
      });
      return;
    }

    res.json({
      network:         "sol",
      supported:       true,
      address,
      symbol:          "SOL",
      label:           "Solana",
      minDeposit:      "0.01",
      explorerTx:      "https://solscan.io/tx/",
      explorerAddress: `https://solscan.io/account/${address}`,
    });
  } catch (err) {
    req.log.error({ err }, "deposit/solana-address: failed");
    res.status(500).json({ error: "Failed to load Solana deposit address" });
  }
});

// ── POST /deposit/solana-verify ───────────────────────────────────────────────
// Verifies a Solana transaction signature and credits the internal ledger.
// Body: { walletAddress, txHash (Solana signature) }
router.post("/deposit/solana-verify", async (req, res) => {
  const { walletAddress, txHash } = req.body ?? {};

  if (!walletAddress || !txHash) {
    res.status(400).json({ error: "walletAddress and txHash are required" });
    return;
  }

  // Basic Solana signature format check (base58, ~87-88 chars)
  if (!/^[1-9A-HJ-NP-Za-km-z]{87,88}$/.test(txHash.trim())) {
    res.status(400).json({ error: "Invalid Solana transaction signature format" });
    return;
  }

  try {
    // Get deposit address
    const overrideRows = await db
      .select()
      .from(platformSettingsTable)
      .where(eq(platformSettingsTable.key, "solana_deposit_address"));

    const depositAddress = overrideRows.length
      ? overrideRows[0].value
      : (process.env.SOLANA_DEPOSIT_ADDRESS ?? null);

    if (!depositAddress) {
      res.status(503).json({ error: "Solana deposits are not yet configured. Please contact support." });
      return;
    }

    // Guard: double-credit (chainId = -1 for Solana)
    const alreadyCredited = await isDepositAlreadyCredited(txHash.trim(), -1);
    if (alreadyCredited) {
      res.status(409).json({ error: "This transaction has already been credited" });
      return;
    }

    // Fetch tx from Solana mainnet RPC
    const rpcRes = await fetch("https://api.mainnet-beta.solana.com", {
      method:  "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "getTransaction",
        params: [
          txHash.trim(),
          { encoding: "jsonParsed", maxSupportedTransactionVersion: 0, commitment: "finalized" },
        ],
      }),
    });

    if (!rpcRes.ok) {
      res.status(400).json({ error: "Could not reach Solana network. Please try again." });
      return;
    }

    const rpcData = await rpcRes.json() as {
      result?: {
        meta?: { err: unknown; preBalances: number[]; postBalances: number[] };
        transaction?: { message?: { accountKeys?: { pubkey: string; signer: boolean }[] } };
      };
    };

    const tx = rpcData.result;
    if (!tx) {
      res.status(400).json({ error: "Transaction not yet finalized on Solana. Please wait for finalization (~30 seconds) and try again." });
      return;
    }

    if (tx.meta?.err) {
      res.status(400).json({ error: "Transaction failed on-chain and cannot be credited." });
      return;
    }

    // Find deposit address index in account keys
    const accountKeys = tx.transaction?.message?.accountKeys ?? [];
    const depIdx = accountKeys.findIndex(
      k => k.pubkey.toLowerCase() === depositAddress.toLowerCase()
    );

    if (depIdx === -1) {
      res.status(400).json({ error: "Transaction does not send SOL to the OrahDEX deposit address. Please ensure you sent to the correct address." });
      return;
    }

    // Verify the fee-payer (accountKeys[0]) is the claimed walletAddress.
    // For Solana-native wallets, the walletAddress should match the transaction
    // sender (base58 public key). Skip this check for EVM addresses (0x…) since
    // they identify the exchange account rather than the Solana signing key.
    if (!walletAddress.startsWith("0x")) {
      const senderKey = accountKeys[0]?.pubkey;
      if (!senderKey || senderKey !== walletAddress) {
        res.status(403).json({
          error: "Transaction sender does not match walletAddress. " +
                 "Only the wallet that sent this transaction may claim the deposit.",
        });
        return;
      }
    }

    const pre  = tx.meta?.preBalances?.[depIdx]  ?? 0;
    const post = tx.meta?.postBalances?.[depIdx] ?? 0;
    const lamports = post - pre;

    if (lamports <= 0) {
      res.status(400).json({ error: "No SOL received at the deposit address in this transaction." });
      return;
    }

    const solAmount = lamports / 1e9; // lamports → SOL

    if (solAmount < 0.01) {
      res.status(400).json({ error: `Deposit amount ${solAmount.toFixed(6)} SOL is below the minimum of 0.01 SOL.` });
      return;
    }

    // Atomically record dedup row and credit in one transaction.
    const solCredited = await recordAndCreditDeposit({
      txHash:     txHash.trim(),
      chainId:    -1,
      userWallet: walletAddress,
      asset:      "SOL",
      amount:     String(solAmount),
    });
    if (!solCredited) {
      res.status(409).json({ error: "This transaction has already been credited" });
      return;
    }

    req.log.info({ walletAddress, txHash, solAmount }, "SOL deposit credited");
    res.json({ success: true, asset: "SOL", amount: solAmount, txHash });
  } catch (err) {
    req.log.error({ err }, "deposit/solana-verify: failed");
    res.status(500).json({ error: "Failed to verify Solana transaction" });
  }
});

// ── GET /deposit/bsv-pending?walletAddress={evm_address} ──────────────────────
// Returns pending and recently confirmed BSV deposits tracked by the SPV
// mempool watcher for the user's internal BSV wallet addresses.
router.get("/deposit/bsv-pending", async (req, res) => {
  const walletAddress = (req.query.walletAddress as string | undefined)?.trim();
  if (!walletAddress) {
    res.status(400).json({ error: "walletAddress is required" });
    return;
  }

  try {
    const [chainStatus, { rows }] = await Promise.all([
      getBsvChainStatus(),
      pool.query<{
        txid:         string;
        bsv_address:  string;
        amount_sat:   string;
        status:       string;
        block_height: number | null;
        detected_at:  Date;
        confirmed_at: Date | null;
      }>(
        `SELECT txid, bsv_address, amount_sat::text, status, block_height,
                detected_at, confirmed_at
         FROM bsv_pending_deposits
         WHERE user_wallet = $1
           AND status IN ('mempool', 'confirmed', 'stale')
           AND detected_at > NOW() - INTERVAL '48 hours'
         ORDER BY detected_at DESC
         LIMIT 20`,
        [walletAddress],
      ),
    ]);

    const chainHeight = chainStatus.blockHeight > 0 ? chainStatus.blockHeight : null;

    const items = rows.map(r => ({
      txid:         r.txid,
      bsvAddress:   r.bsv_address,
      amountSat:    Number(r.amount_sat),
      amountBsv:    (Number(r.amount_sat) / 1e8).toFixed(8),
      status:       r.status,
      blockHeight:  r.block_height,
      chainHeight,
      confirmations: (r.block_height && chainHeight)
        ? Math.max(0, chainHeight - r.block_height + 1)
        : null,
      detectedAt:   r.detected_at.toISOString(),
      confirmedAt:  r.confirmed_at?.toISOString() ?? null,
      explorerUrl:  `${BSV_NET.explorer}/tx/${r.txid}`,
    }));

    res.json(items);
  } catch (err) {
    req.log.error({ err }, "deposit/bsv-pending: failed");
    res.status(500).json({ error: "Failed to fetch pending BSV deposits" });
  }
});

export default router;
