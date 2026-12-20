import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import test from "node:test";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../../..");
const read = (relativePath) => readFile(path.join(root, relativePath), "utf8");
const [
  manifestText,
  registryModule,
  adminRoutes,
  registryUi,
  walletDeployUi,
  packageJson,
  replitConfig,
  feeConfigUi,
  escrowDeployScript,
  ammDeployScript,
  stakingContract,
  stakingTest,
  replitNotes,
] = await Promise.all([
  read("artifacts/orahdex-contracts/deployments/wallet-owned-evm-manifest.json"),
  read("artifacts/api-server/src/lib/exchangeContractRegistry.ts"),
  read("artifacts/api-server/src/routes/admin.ts"),
  read("artifacts/bsv-dex/src/pages/admin/ExchangeContractRegistry.tsx"),
  read("artifacts/bsv-dex/src/pages/admin/WalletOrderbookDeployment.tsx"),
  read("artifacts/bsv-dex/package.json"),
  read(".replit"),
  read("artifacts/bsv-dex/src/pages/admin/FeeConfig.tsx"),
  read("artifacts/orahdex-contracts/scripts/deploy-orderbook-escrow.mjs"),
  read("artifacts/orahdex-contracts/scripts/deploy.ts"),
  read("artifacts/orahdex-contracts/contracts/OrahNativeStaking.sol"),
  read("artifacts/orahdex-contracts/test/OrahNativeStaking.test.js"),
  read("replit.md"),
]);
const manifest = JSON.parse(manifestText);

// Wallet rotation: the historical manifest still records the compromised
// former treasury; every active config/code/UI/deploy/test surface must
// use the rotated treasury instead.
const COMPROMISED_WALLET = manifest.intendedFeeRecipientAndDeployer;
const ROTATED_WALLET = "0xEEEB1f1e14532E81151BF01355ef237AFAD47F15";

test("historical Ethereum orderbook manifest is retained unchanged for audit", () => {
  const ethereum = manifest.networks.find((network) => network.chainId === 1);
  assert.equal(ethereum.orderbook.feeRecipient.toLowerCase(), COMPROMISED_WALLET.toLowerCase());
  assert.equal(ethereum.orderbook.feeBps, 10);
  assert.equal(ethereum.orderbook.deployer.toLowerCase(), COMPROMISED_WALLET.toLowerCase());
  assert.match(ethereum.orderbook.status, /receipt_lookup_pending/);
});

test("legacy generic escrows cannot be mistaken for orderbook escrow", () => {
  for (const network of manifest.networks) {
    if (network.genericEscrow) assert.equal(network.genericEscrow.orderbookCompatible, false);
    if (network.chainId !== 1) assert.equal(network.orderbook.tradingEnabled, false);
  }
  assert.equal(manifest.networks.find((network) => network.chainId === 56).orderbook.tradingEnabled, false);
});

test("registry captures EVM and non-EVM items and strips secret-like data", () => {
  assert.match(registryModule, /BSV Mainnet/);
  assert.match(registryModule, /Bitcoin Mainnet/);
  assert.match(registryModule, /Solana Mainnet/);
  assert.match(registryModule, /TRON Mainnet/);
  assert.match(registryModule, /XRP Ledger/);
  assert.match(registryModule, /private.?key|seed.?phrase|mnemonic/);
  assert.match(registryModule, /0x\[0-9a-f\]\{64\}/i);
});

test("Admin registry persists public metadata and verification never activates trading", () => {
  assert.match(adminRoutes, /router\.get\("\/contracts\/registry"/);
  assert.match(adminRoutes, /router\.put\("\/contracts\/registry"/);
  assert.match(adminRoutes, /router\.post\("\/contracts\/registry\/verify"/);
  assert.match(adminRoutes, /EXCHANGE_CONTRACT_REGISTRY_DB_KEY/);
  assert.match(adminRoutes, /tradingConfigurationChanged: false/);
  assert.match(registryUi, /JSON/);
  assert.match(registryUi, /CSV/);
  assert.match(registryUi, /does not deploy contracts, change escrow settings, or enable trading/);
});

test("wallet deployment requires the rotated signer, selected chain, and user confirmation", () => {
  assert.match(walletDeployUi, new RegExp(ROTATED_WALLET));
  assert.match(walletDeployUi, /wallet\.data\.deployContract/);
  assert.match(walletDeployUi, /hasRequestedWallet && isCorrectChain && acknowledged/);
  assert.match(walletDeployUi, /Export ABI \+ bytecode/);
  assert.doesNotMatch(walletDeployUi, /privateKey\s*:/);
  const scripts = JSON.parse(packageJson).scripts;
  assert.match(scripts.prebuild, /prepare:orderbook-artifact/);
});

test("wallet rotation: active surfaces use the rotated treasury, never the compromised wallet", () => {
  const activeSurfaces = {
    replitConfig,
    registryModule,
    walletDeployUi,
    feeConfigUi,
    escrowDeployScript,
    ammDeployScript,
    stakingContract,
    stakingTest,
  };
  for (const [name, source] of Object.entries(activeSurfaces)) {
    assert.ok(
      !source.toLowerCase().includes(COMPROMISED_WALLET.toLowerCase()),
      `${name} must not reference the compromised former treasury`,
    );
    assert.ok(source.includes(ROTATED_WALLET), `${name} must reference the rotated treasury`);
  }
});

test("wallet rotation: .replit holds escrow and matching disabled with no vault configured", () => {
  assert.match(replitConfig, /^VAULT_CONTRACT_ADDRESS = ""$/m);
  assert.match(replitConfig, new RegExp(`^EVM_ORDERBOOK_FEE_RECIPIENT = "${ROTATED_WALLET}"$`, "m"));
  assert.match(replitConfig, /^EVM_ORDERBOOK_ESCROW_ENABLED = "false"$/m);
  assert.match(replitConfig, /^EVM_ORDERBOOK_MATCHING_ENABLED = "false"$/m);
});

test("wallet rotation: deployed escrow is marked superseded, new deployment required", () => {
  assert.match(registryModule, /SUPERSEDED: this escrow's immutable fee recipient is the compromised former treasury/);
  assert.match(registryModule, /A new escrow deployment with the rotated fee recipient is required/);
  assert.match(registryModule, /verificationStatus: "mismatch"/);
  assert.match(feeConfigUi, /existing Ethereum mainnet escrow is superseded/);
  assert.match(replitNotes, /Wallet rotation \(2026-12-20\) — superseded/);
  assert.match(replitNotes, /new escrow deployment is required/);
  assert.ok(replitNotes.includes(ROTATED_WALLET));
});
