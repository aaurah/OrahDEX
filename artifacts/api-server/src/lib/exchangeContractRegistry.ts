import { isAddress } from "viem";

export type RegistryVerificationStatus =
  | "interface_verified"
  | "code_present"
  | "needs_verification"
  | "manifest_only"
  | "not_deployed"
  | "not_configured"
  | "verification_failed"
  | "mismatch"
  | "manual_review_required";

export type RegistryEcosystem = "EVM" | "BSV" | "BTC" | "SOL" | "TRON" | "XRP";

export interface ExchangeContractRecord {
  id: string;
  network: string;
  ecosystem: RegistryEcosystem;
  chainId: number | null;
  product: string;
  contractType: string;
  label: string;
  address: string | null;
  deployer: string | null;
  owner: string | null;
  relayer: string | null;
  feeRecipient: string | null;
  feeBps: number | null;
  deploymentTxHash: string | null;
  deploymentBlock: number | null;
  abiId: string | null;
  artifactRef: string | null;
  bytecodeHash: string | null;
  scriptHash: string | null;
  explorerUrl: string | null;
  verificationStatus: RegistryVerificationStatus;
  verificationDetails: string;
  lastVerifiedAt: string | null;
  notes: string;
  source: "repository_manifest" | "admin";
}

// Rotated treasury/fee recipient for NEW deployments only. The previously
// deployed Ethereum escrow below has an immutable fee recipient pointing at
// the compromised former treasury; it is superseded and must not be enabled.
// A new escrow deployment with this recipient is required before any use.
const FEE_WALLET = "0xEEEB1f1e14532E81151BF01355ef237AFAD47F15";
const LEGACY_ESCROW = "0xeE234cEb85697b64800E696699b7841e00413B4f";
const LEGACY_RELAYER = "0x5A391a3A2d6d885C412FE24be624126694de08dA";
const ORDERBOOK_SOURCE = "artifacts/orahdex-contracts/contracts/OrahDEXOrderbookEscrow.sol";

function row(
  id: string,
  network: string,
  ecosystem: RegistryEcosystem,
  chainId: number | null,
  product: string,
  contractType: string,
  label: string,
  values: Partial<ExchangeContractRecord> = {},
): ExchangeContractRecord {
  return {
    id,
    network,
    ecosystem,
    chainId,
    product,
    contractType,
    label,
    address: null,
    deployer: null,
    owner: null,
    relayer: null,
    feeRecipient: null,
    feeBps: null,
    deploymentTxHash: null,
    deploymentBlock: null,
    abiId: null,
    artifactRef: null,
    bytecodeHash: null,
    scriptHash: null,
    explorerUrl: null,
    verificationStatus: "not_configured",
    verificationDetails: "",
    lastVerifiedAt: null,
    notes: "",
    source: "repository_manifest",
    ...values,
  };
}

const EVM_NETWORKS = [
  { chainId: 1, network: "Ethereum", explorer: "https://etherscan.io" },
  { chainId: 56, network: "BNB Chain", explorer: "https://bscscan.com" },
  { chainId: 137, network: "Polygon", explorer: "https://polygonscan.com" },
  { chainId: 8453, network: "Base", explorer: "https://basescan.org" },
  { chainId: 42161, network: "Arbitrum One", explorer: "https://arbiscan.io" },
  { chainId: 10, network: "Optimism", explorer: "https://optimistic.etherscan.io" },
  { chainId: 43114, network: "Avalanche", explorer: "https://snowtrace.io" },
  { chainId: 324, network: "zkSync Era", explorer: "https://explorer.zksync.io" },
  { chainId: 59144, network: "Linea", explorer: "https://lineascan.build" },
  { chainId: 534352, network: "Scroll", explorer: "https://scrollscan.com" },
  { chainId: 1329, network: "Sei EVM", explorer: "https://seitrace.com" },
  { chainId: 130, network: "Unichain", explorer: "https://uniscan.xyz" },
] as const;

const records: ExchangeContractRecord[] = [];

for (const network of EVM_NETWORKS) {
  const isEthereum = network.chainId === 1;
  records.push(row(
    `orderbook-escrow-${network.chainId}`,
    network.network,
    "EVM",
    network.chainId,
    "OrahDEX spot orderbook",
    "orderbook-escrow",
    "OrahDEX Orderbook Escrow",
    isEthereum
      ? {
          address: "0x50ca6cebad36bddc73752ad4f0ab6401a1625ed9",
          // Required rotated recipient. This deployed contract's immutable
          // fee recipient is the compromised former treasury (see the
          // historical deployment manifest), so it does NOT match this
          // value: verification must report a mismatch, never a pass.
          feeRecipient: FEE_WALLET,
          feeBps: 10,
          deploymentTxHash: "0x19113337c650bece8ddb1b13c4709a52bbc0a508c76d5164f5c710defab05cef",
          deploymentBlock: 26423727,
          abiId: "OrahDEXOrderbookEscrow",
          artifactRef: ORDERBOOK_SOURCE,
          explorerUrl: `${network.explorer}/address/0x50ca6cebad36bddc73752ad4f0ab6401a1625ed9`,
          verificationStatus: "mismatch",
          lastVerifiedAt: null,
          verificationDetails: "SUPERSEDED: this escrow's immutable fee recipient is the compromised former treasury and cannot be rotated in place. Do not enable it. A new escrow deployment with the rotated fee recipient is required, followed by on-chain verification.",
          notes: "SUPERSEDED — do not use or enable. New escrow deployment required with the rotated fee recipient; escrow and matching stay disabled until that deployment is verified. Historical deployment records are retained unchanged for audit.",
        }
      : {
          explorerUrl: network.explorer,
          verificationStatus: "not_deployed",
          verificationDetails: "No compatible orderbook escrow deployment is recorded for this network.",
          notes: "Orderbook trading must remain disabled until a wallet-signed deployment and on-chain verification are completed.",
        },
  ));

  records.push(row(
    `generic-escrow-${network.chainId}`,
    network.network,
    "EVM",
    network.chainId,
    "Legacy generic escrow",
    "generic-escrow",
    "Legacy OrahDEX Escrow",
    {
      address: LEGACY_ESCROW,
      deployer: LEGACY_RELAYER,
      relayer: LEGACY_RELAYER,
      explorerUrl: `${network.explorer}/address/${LEGACY_ESCROW}`,
      verificationStatus: "manifest_only",
      abiId: "OrahDEXEscrow",
      artifactRef: "artifacts/orahdex-contracts/contracts/OrahDEXEscrow.sol",
      verificationDetails: "Address and relayer are present in the repository deployment manifest; not live-verified in this registry.",
      notes: "This generic escrow is not the orderbook escrow and its recorded relayer differs from the requested wallet. Do not use it to enable wallet-funded orderbook trading.",
    },
  ));
}

records.push(
  row(
    "htlc-ethereum-mainnet",
    "Ethereum",
    "EVM",
    1,
    "EVM atomic swaps",
    "htlc",
    "Ethereum HTLC",
    {
      verificationStatus: "manual_review_required",
      verificationDetails: "The address is configured through secret-managed runtime settings and is not read or exposed by this registry.",
      abiId: "OrahDEXHTLC",
      artifactRef: "artifacts/orahdex-contracts/contracts/OrahDEXHTLC.sol",
      notes: "Import only the public deployed address for review. The registry never reads or stores private keys or credentials.",
    },
  ),
  row(
    "htlc-bnb-mainnet",
    "BNB Chain",
    "EVM",
    56,
    "EVM atomic swaps",
    "htlc",
    "BNB Chain HTLC",
    {
      verificationStatus: "manual_review_required",
      verificationDetails: "No public HTLC address is recorded in the deployment manifest; secret-managed runtime settings are not read.",
      abiId: "OrahDEXHTLC",
      artifactRef: "artifacts/orahdex-contracts/contracts/OrahDEXHTLC.sol",
      notes: "Not enabled for orderbook trading. Import a public address and verify code/roles before use.",
    },
  ),
  row(
    "generic-escrow-11155111",
    "Sepolia",
    "EVM",
    11155111,
    "Test deployment",
    "generic-escrow",
    "Sepolia OrahDEX Escrow",
    {
      address: "0x4deb6023abD9E1C640aDa35201be8ff591d21cF2",
      // Required rotated relayer; the historical deployment's relayer is
      // the compromised former treasury, so verification must mismatch.
      relayer: FEE_WALLET,
      explorerUrl: "https://sepolia.etherscan.io/address/0x4deb6023abD9E1C640aDa35201be8ff591d21cF2",
      verificationStatus: "mismatch",
      abiId: "OrahDEXEscrow",
      artifactRef: "artifacts/orahdex-contracts/contracts/OrahDEXEscrow.sol",
      verificationDetails: "SUPERSEDED: historical Sepolia deployment recorded with the compromised former treasury as relayer (see historical deployment manifest). Redeploy with the rotated wallet before any use.",
      notes: "SUPERSEDED generic escrow, not an orderbook escrow. Testnet only; do not use until redeployed with the rotated wallet.",
    },
  ),
  row(
    "htlc-11155111",
    "Sepolia",
    "EVM",
    11155111,
    "Test deployment",
    "htlc",
    "Sepolia SHA-256 HTLC",
    {
      address: "0xEAf98cf919Fd96874cd72c771D5d1a4FfDa735C8",
      explorerUrl: "https://sepolia.etherscan.io/address/0xEAf98cf919Fd96874cd72c771D5d1a4FfDa735C8",
      verificationStatus: "manifest_only",
      abiId: "OrahDEXHTLC",
      artifactRef: "artifacts/orahdex-contracts/contracts/OrahDEXHTLC.sol",
      verificationDetails: "Address is present in the repository deployment manifest; not live-verified in this registry.",
      notes: "Permissionless secret reveal and sender-only refund; does not provide orderbook matching or fee routing.",
    },
  ),
  row(
    "amm-factory-11155111",
    "Sepolia",
    "EVM",
    11155111,
    "OrahDEX AMM",
    "amm-factory",
    "Sepolia OrahPairFactory",
    {
      address: "0x8c6bdD68078Eb20b99dd8E644fF347013415220c",
      explorerUrl: "https://sepolia.etherscan.io/address/0x8c6bdD68078Eb20b99dd8E644fF347013415220c",
      verificationStatus: "manifest_only",
      abiId: "OrahPairFactory",
      artifactRef: "artifacts/orahdex-contracts/contracts/OrahFactory.sol",
      notes: "Testnet AMM factory; separate from the peer-to-peer orderbook.",
    },
  ),
  row(
    "amm-router-11155111",
    "Sepolia",
    "EVM",
    11155111,
    "OrahDEX AMM",
    "amm-router",
    "Sepolia OrahRouter",
    {
      address: "0x03EdB4b914A0D05E6Aee0a8389A90eE33c8f664a",
      explorerUrl: "https://sepolia.etherscan.io/address/0x03EdB4b914A0D05E6Aee0a8389A90eE33c8f664a",
      verificationStatus: "manifest_only",
      abiId: "OrahRouter",
      artifactRef: "artifacts/orahdex-contracts/contracts/OrahRouter.sol",
      notes: "Testnet AMM router; separate from the peer-to-peer orderbook.",
    },
  ),
  row(
    "amm-weth-11155111",
    "Sepolia",
    "EVM",
    11155111,
    "OrahDEX AMM",
    "wrapped-native-token",
    "Sepolia WETH",
    {
      address: "0x7b79995e5f793A07Bc00c21412e50Ecae098E7f9",
      explorerUrl: "https://sepolia.etherscan.io/address/0x7b79995e5f793A07Bc00c21412e50Ecae098E7f9",
      verificationStatus: "manifest_only",
      notes: "AMM dependency recorded in the Sepolia deployment manifest.",
    },
  ),
  row(
    "token-a8-ethereum",
    "Ethereum",
    "EVM",
    1,
    "A8/ETH orderbook",
    "erc20-token",
    "A8 Token",
    {
      address: "0x3e5a19c91266ad8ce2477b91585d1856b84062df",
      explorerUrl: "https://etherscan.io/address/0x3e5a19c91266ad8ce2477b91585d1856b84062df",
      verificationStatus: "needs_verification",
      notes: "Settlement-token dependency for the A8/ETH orderbook pair.",
    },
  ),
  row(
    "native-eth-ethereum",
    "Ethereum",
    "EVM",
    1,
    "A8/ETH orderbook",
    "native-asset",
    "ETH Native Asset",
    {
      address: "native",
      verificationStatus: "interface_verified",
      verificationDetails: "Native ETH has no token contract address.",
      notes: "Settlement-asset dependency for the A8/ETH orderbook pair.",
    },
  ),
  row(
    "native-bnb-bnb-chain",
    "BNB Chain",
    "EVM",
    56,
    "Future route",
    "native-asset",
    "BNB Native Asset",
    {
      address: "native",
      verificationStatus: "not_deployed",
      notes: "Native asset entry only; no verified A8/BNB orderbook escrow is deployed.",
    },
  ),
  row(
    "vault-contract-unresolved",
    "EVM network set by secret",
    "EVM",
    null,
    "OrahDEX Vault",
    "vault",
    "Vault Contract",
    {
      verificationStatus: "manual_review_required",
      verificationDetails: "The deployment address and chain are secret-managed and are not read or exposed by this registry.",
      notes: "Import the public address and chain ID here to include them in the public contract registry. Do not enter a private key or credential.",
    },
  ),
);

for (const [ecosystem, network, label] of [
  ["BSV", "BSV Mainnet", "BSV escrow script"],
  ["BTC", "Bitcoin Mainnet", "Bitcoin swap script"],
  ["SOL", "Solana Mainnet", "Solana settlement program"],
  ["TRON", "TRON Mainnet", "TRON settlement contract"],
  ["XRP", "XRP Ledger", "XRP settlement mechanism"],
] as const) {
  records.push(row(
    `non-evm-${ecosystem.toLowerCase()}-settlement`,
    network,
    ecosystem,
    null,
    "Cross-chain settlement",
    "settlement-contract-or-script",
    label,
    {
      verificationStatus: "not_configured",
      verificationDetails: "No exact deployed address or script identifier is recorded in the repository deployment manifests.",
      notes: "Keep wallet-to-wallet trading disabled until the chain-specific settlement path and refund/recovery behavior are verified.",
    },
  ));
}

export const DEFAULT_EXCHANGE_CONTRACT_REGISTRY: ExchangeContractRecord[] = records;

const SAFE_ID = /^[a-z0-9][a-z0-9._-]{1,95}$/;
const SAFE_STATUS = new Set<RegistryVerificationStatus>([
  "interface_verified",
  "code_present",
  "needs_verification",
  "manifest_only",
  "not_deployed",
  "not_configured",
  "verification_failed",
  "mismatch",
  "manual_review_required",
]);
const SAFE_ECOSYSTEM = new Set<RegistryEcosystem>(["EVM", "BSV", "BTC", "SOL", "TRON", "XRP"]);

function text(value: unknown, maxLength: number, fallback = ""): string {
  if (typeof value !== "string") return fallback;
  return value.trim().slice(0, maxLength);
}

function nullableText(value: unknown, maxLength: number): string | null {
  const normalized = text(value, maxLength);
  return normalized ? normalized : null;
}

export function sanitizeExchangeContractRecord(
  input: unknown,
  existing?: ExchangeContractRecord,
): ExchangeContractRecord | null {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  const raw = input as Record<string, unknown>;
  const id = text(raw.id, 96);
  const network = text(raw.network, 80);
  const ecosystem = text(raw.ecosystem, 8) as RegistryEcosystem;
  const contractType = text(raw.contractType, 60);
  const label = text(raw.label, 120);
  if (!SAFE_ID.test(id) || !network || !SAFE_ECOSYSTEM.has(ecosystem) || !contractType || !label) return null;

  const chainIdValue = raw.chainId;
  const chainId = chainIdValue === null || chainIdValue === "" || chainIdValue === undefined
    ? null
    : Number(chainIdValue);
  if (chainId !== null && (!Number.isSafeInteger(chainId) || chainId <= 0)) return null;
  if (ecosystem !== "EVM" && chainId !== null) return null;

  let address = nullableText(raw.address, 240);
  if (ecosystem === "EVM" && address && address !== "native" && !isAddress(address)) return null;
  if (address === "native" && contractType !== "native-asset") return null;
  if (ecosystem === "EVM") {
    for (const role of [raw.deployer, raw.owner, raw.relayer, raw.feeRecipient]) {
      const roleAddress = nullableText(role, 120);
      if (roleAddress && !isAddress(roleAddress)) return null;
    }
  }

  const feeBpsValue = raw.feeBps;
  const feeBps = feeBpsValue === null || feeBpsValue === "" || feeBpsValue === undefined
    ? null
    : Number(feeBpsValue);
  if (feeBps !== null && (!Number.isInteger(feeBps) || feeBps < 0 || feeBps > 10_000)) return null;

  const deploymentBlockValue = raw.deploymentBlock;
  const deploymentBlock = deploymentBlockValue === null || deploymentBlockValue === "" || deploymentBlockValue === undefined
    ? null
    : Number(deploymentBlockValue);
  if (deploymentBlock !== null && (!Number.isSafeInteger(deploymentBlock) || deploymentBlock < 0)) return null;

  const explorerUrl = nullableText(raw.explorerUrl, 500);
  if (explorerUrl && !/^https:\/\//i.test(explorerUrl)) return null;
  const notes = text(raw.notes, 1000);
  if (/\b(private key|seed phrase|mnemonic|password|api key|access token|recovery phrase)\b/i.test(notes)) return null;
  if (/0x[0-9a-f]{64}/i.test(notes)) return null;

  const addressChanged = existing?.address !== address || existing?.chainId !== chainId;
  const verificationStatus = existing && !addressChanged
    ? existing.verificationStatus
    : "needs_verification";

  return {
    id,
    network,
    ecosystem,
    chainId,
    product: text(raw.product, 100),
    contractType,
    label,
    address,
    deployer: nullableText(raw.deployer, 120),
    owner: nullableText(raw.owner, 120),
    relayer: nullableText(raw.relayer, 120),
    feeRecipient: nullableText(raw.feeRecipient, 120),
    feeBps,
    deploymentTxHash: nullableText(raw.deploymentTxHash, 200),
    deploymentBlock,
    abiId: nullableText(raw.abiId, 120),
    artifactRef: nullableText(raw.artifactRef, 300),
    bytecodeHash: nullableText(raw.bytecodeHash, 200),
    scriptHash: nullableText(raw.scriptHash, 240),
    explorerUrl,
    verificationStatus: SAFE_STATUS.has(verificationStatus) ? verificationStatus : "needs_verification",
    verificationDetails: addressChanged ? "Address or network changed; verify this record again." : text(raw.verificationDetails, 500),
    lastVerifiedAt: addressChanged ? null : nullableText(existing?.lastVerifiedAt, 60),
    notes,
    source: existing?.source ?? "admin",
  };
}
