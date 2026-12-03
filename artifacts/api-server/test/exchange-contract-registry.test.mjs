import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import test from "node:test";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../../..");
const [manifestText, registryModule, adminRoutes, registryUi, walletDeployUi, packageJson] = await Promise.all([
  readFile(path.join(root, "artifacts/orahdex-contracts/deployments/wallet-owned-evm-manifest.json"), "utf8"),
  readFile(path.join(root, "artifacts/api-server/src/lib/exchangeContractRegistry.ts"), "utf8"),
  readFile(path.join(root, "artifacts/api-server/src/routes/admin.ts"), "utf8"),
  readFile(path.join(root, "artifacts/bsv-dex/src/pages/admin/ExchangeContractRegistry.tsx"), "utf8"),
  readFile(path.join(root, "artifacts/bsv-dex/src/pages/admin/WalletOrderbookDeployment.tsx"), "utf8"),
  readFile(path.join(root, "artifacts/bsv-dex/package.json"), "utf8"),
]);
const manifest = JSON.parse(manifestText);

test("Ethereum orderbook contract records the requested wallet and fixed fee", () => {
  const ethereum = manifest.networks.find((network) => network.chainId === 1);
  assert.equal(ethereum.orderbook.feeRecipient.toLowerCase(), manifest.intendedFeeRecipientAndDeployer.toLowerCase());
  assert.equal(ethereum.orderbook.feeBps, 10);
  assert.equal(ethereum.orderbook.deployer.toLowerCase(), manifest.intendedFeeRecipientAndDeployer.toLowerCase());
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

test("wallet deployment requires the specified signer, selected chain, and user confirmation", () => {
  assert.match(walletDeployUi, /0x67C7f23eE49B6417661748F23F743C0B274039e2/);
  assert.match(walletDeployUi, /wallet\.data\.deployContract/);
  assert.match(walletDeployUi, /hasRequestedWallet && isCorrectChain && acknowledged/);
  assert.match(walletDeployUi, /Export ABI \+ bytecode/);
  assert.doesNotMatch(walletDeployUi, /privateKey\s*:/);
  const scripts = JSON.parse(packageJson).scripts;
  assert.match(scripts.prebuild, /prepare:orderbook-artifact/);
});
