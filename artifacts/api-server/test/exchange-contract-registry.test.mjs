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
const COMPROMISED_WALLET = "0x67C7f23eE49B6417661748F23F743C0B274039e2";
const ROTATED_WALLET = "0xEEEB1f1e14532E81151BF01355ef237AFAD47F15";

test("Ethereum orderbook manifest records replacement paused escrow", () => {
  const ethereum = manifest.networks.find((network) => network.chainId === 1);
  assert.equal(manifest.intendedFeeRecipientAndDeployer, ROTATED_WALLET);
  assert.equal(ethereum.orderbook.address, "0x70109f4319d2c1e2220d3e938f6002c4db608e2d");
  assert.equal(ethereum.orderbook.feeRecipient, ROTATED_WALLET);
  assert.equal(ethereum.orderbook.feeBps, 10);
  assert.equal(ethereum.orderbook.deployer, ROTATED_WALLET);
  assert.equal(ethereum.orderbook.paused, true);
  assert.equal(ethereum.orderbook.supersedes, "0x50ca6cebad36bddc73752ad4f0ab6401a1625ed9");
  assert.match(ethereum.orderbook.status, /deployed_paused_verified_flags_false/);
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

test("wallet rotation: replacement escrow deployed paused, flags false", () => {
  assert.ok(registryModule.includes("0x70109f4319d2c1e2220d3e938f6002c4db608e2d"));
  assert.match(registryModule, /supersedes 0x50ca6cebad36bddc73752ad4f0ab6401a1625ed9/);
  assert.match(registryModule, /paused=true/);
  assert.match(registryModule, /verificationStatus: "code_present"/);
  assert.match(feeConfigUi, /Replacement escrow 0x70109f4319d2c1e2220d3e938f6002c4db608e2d deployed paused/);
  assert.match(replitConfig, /^EVM_ORDERBOOK_ESCROW_ETH = "0x70109f4319d2c1e2220d3e938f6002c4db608e2d"$/m);
  assert.match(replitConfig, /^EVM_ORDERBOOK_ESCROW_ETH_DEPLOY_BLOCK = "26699492"$/m);
  assert.match(replitConfig, /^EVM_ORDERBOOK_ESCROW_RUNTIME_CODE_HASH = "0xb5afd4f6e17b0d059c70471a33f9e0e12121e303fce5c96ea229c346de578b63"$/m);
  assert.match(replitConfig, /^EVM_ORDERBOOK_ESCROW_OWNER = "0xEEEB1f1e14532E81151BF01355ef237AFAD47F15"$/m);
  assert.match(replitConfig, /^EVM_ORDERBOOK_ESCROW_ENABLED = "false"$/m);
  assert.match(replitConfig, /^EVM_ORDERBOOK_MATCHING_ENABLED = "false"$/m);
});
