/**
 * Emergency recovery: cancel all unreleased deposits for a depositor and
 * refund them. Called by the relayer (which has cancel authority per the
 * OrahDEXEscrow contract).
 *
 *   Dry-run (default, lists unreleased deposits, cancels NOTHING):
 *     node scripts/recover-locked-funds.mjs --chain ethereum --depositor 0x...
 *   Confirmed cancel-all (re-audit 18, R18-3 — no mainnet default, no
 *   cancel on invocation):
 *     DEPLOYER_PRIVATE_KEY=0x... node scripts/recover-locked-funds.mjs \
 *       --chain ethereum --depositor 0x... \
 *       --confirm-cancel-all --expected-count <dry-run unreleased count>
 */

import { ethers } from "ethers";

const CHAINS = {
  ethereum: {
    chainId: 1,
    escrow:  "0xeE234cEb85697b64800E696699b7841e00413B4f",
    rpcs: [
      "https://ethereum-rpc.publicnode.com",
      "https://1rpc.io/eth",
      "https://cloudflare-eth.com",
    ],
  },
  sepolia: {
    chainId: 11155111,
    escrow:  "0x4deb6023abD9E1C640aDa35201be8ff591d21cF2",
    rpcs: [
      "https://eth-sepolia.public.blastapi.io",
      "https://sepolia.drpc.org",
    ],
  },
};

const ABI = [
  "function cancel(bytes32 orderId) external",
  "function getDeposit(bytes32 orderId) external view returns (address depositor, address token, uint256 amount, uint64 lockedAt, bool released)",
  "function getDepositorOrders(address depositor) external view returns (bytes32[])",
  "function relayer() external view returns (address)",
];

export function parseArgs(argv = process.argv.slice(2)) {
  let chain = null, depositor = null, confirm = false, expectedCount;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--chain") chain = argv[++i];
    else if (argv[i] === "--depositor") depositor = argv[++i];
    else if (argv[i] === "--confirm-cancel-all") confirm = true;
    else if (argv[i] === "--expected-count") expectedCount = Number(argv[++i]);
    else throw new Error(`Unknown argument ${argv[i]}`);
  }
  if (!chain) throw new Error("--chain is required (no mainnet default)");
  if (!depositor || !/^0x[0-9a-fA-F]{40}$/.test(depositor)) {
    throw new Error("--depositor 0x... (valid address) required");
  }
  if (confirm && (!Number.isSafeInteger(expectedCount) || expectedCount < 0)) {
    throw new Error("--confirm-cancel-all requires --expected-count with the exact dry-run unreleased count");
  }
  if (!confirm && expectedCount !== undefined) {
    throw new Error("--expected-count is only valid with --confirm-cancel-all");
  }
  return { chain, depositor, confirm, expectedCount };
}

async function getProvider(rpcs, chainId) {
  for (const url of rpcs) {
    try {
      const p = new ethers.JsonRpcProvider(url, chainId);
      const net = await p.getNetwork();
      if (Number(net.chainId) === chainId) {
        console.log(`✓ RPC ${url}`);
        return p;
      }
    } catch (e) { /* next */ }
  }
  throw new Error("No RPC reachable");
}

async function main() {
  const { chain, depositor, confirm, expectedCount } = parseArgs();
  const cfg = CHAINS[chain];
  if (!cfg) throw new Error(`Unknown chain ${chain}`);

  const provider = await getProvider(cfg.rpcs, cfg.chainId);
  let relayerWallet = null;
  if (confirm) {
    const pk = process.env.DEPLOYER_PRIVATE_KEY;
    if (!pk) throw new Error("DEPLOYER_PRIVATE_KEY not set (required only for --confirm-cancel-all)");
    relayerWallet = new ethers.Wallet(pk.startsWith("0x") ? pk : "0x" + pk, provider);
  }
  const escrow = new ethers.Contract(cfg.escrow, ABI, relayerWallet ?? provider);

  const onChainRelayer = await escrow.relayer();
  console.log(`Contract relayer: ${onChainRelayer}`);
  if (confirm) {
    console.log(`Our wallet:       ${relayerWallet.address}`);
    if (onChainRelayer.toLowerCase() !== relayerWallet.address.toLowerCase()) {
      throw new Error("Wallet is not the contract relayer — cannot cancel.");
    }
  } else {
    console.log("DRY-RUN: listing only, nothing will be cancelled. Re-run with --confirm-cancel-all --expected-count <unreleased> to cancel.");
  }

  console.log(`\nLooking up locked orders for ${depositor} on ${chain}...`);
  const orderIds = await escrow.getDepositorOrders(depositor);
  console.log(`Found ${orderIds.length} order(s) ever locked by this depositor.`);

  // Inventory first: the confirmed run must match the dry-run count
  // exactly, or it cancels nothing.
  const deposits = [];
  for (const oid of orderIds) deposits.push([oid, await escrow.getDeposit(oid)]);
  const unreleased = deposits.filter(([, d]) => !(d.released ?? d[4]));
  console.log(`Unreleased: ${unreleased.length}`);
  if (confirm && unreleased.length !== expectedCount) {
    throw new Error(`Expected-count mismatch: dry-run said ${expectedCount}, chain now shows ${unreleased.length} unreleased. Cancelling nothing; re-run dry-run.`);
  }

  let recoveredCount = 0;
  let totalEthRecovered = 0n;

  for (const [oid, dep] of deposits) {
    const released = dep.released ?? dep[4];
    const amount   = dep.amount   ?? dep[2];
    const token    = dep.token    ?? dep[1];

    if (released) {
      console.log(`  · ${oid} — already released/cancelled, skip`);
      continue;
    }
    const isEth = token === ethers.ZeroAddress;
    console.log(`  → ${oid}  amount=${amount.toString()}  token=${isEth ? "ETH" : token}`);

    if (!confirm) {
      console.log("    dry-run: would cancel");
      continue;
    }
    try {
      const tx = await escrow.cancel(oid);
      console.log(`    tx: ${tx.hash}`);
      const rcpt = await tx.wait();
      console.log(`    ✓ confirmed in block ${rcpt.blockNumber}`);
      recoveredCount++;
      if (isEth) totalEthRecovered += amount;
    } catch (e) {
      console.log(`    ✗ failed: ${e.shortMessage ?? e.message}`);
    }
  }

  console.log(`\nDone. Recovered ${recoveredCount} order(s).`);
  if (totalEthRecovered > 0n) {
    console.log(`Total ETH refunded: ${ethers.formatEther(totalEthRecovered)} ETH`);
  }
}

import { pathToFileURL } from "node:url";
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().catch((e) => { console.error(e.message ?? e); process.exit(1); });
}
