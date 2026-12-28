import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ContractFactory, Interface, Wallet, formatEther, isAddress, ZeroAddress } from "ethers";

const CHAIN_ID = 1;
const FEE_BPS = 10;
const REQUIRED_WALLET = "0xEEEB1f1e14532E81151BF01355ef237AFAD47F15";
const REQUIRED_RELAYER = "0x1b6eE849f0336c6891f3Be11b90eb3C7d778781A";
const SUPERSEDED_ESCROW = "0x50ca6cebad36bddc73752ad4f0ab6401a1625ed9";
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const artifactPath = path.join("/tmp/orahdex-hardhat-artifacts", "contracts", "OrahDEXOrderbookEscrow.sol", "OrahDEXOrderbookEscrow.json");
const precompiledPath = path.join(__dirname, "..", "deployments", "orderbook-escrow-precompiled.json");
// Pinned hash of the verified precompiled creation bytecode. The fallback
// (Termux/aarch64, where Hardhat compile fails HH18) refuses any artifact
// whose bytecode does not hash to this value.
const APPROVED_BYTECODE_SHA256 = "3bd7926b9542c2c7bbec3f61248bc0b31a9052f0a6958bc54602d7e0cfc15cd6";

export function verifyPinnedArtifact(artifact) {
  const bytecode = String(artifact?.bytecode ?? "");
  if (!/^0x(?:[0-9a-fA-F]{2})+$/.test(bytecode)) {
    throw new Error("Contract artifact bytecode is malformed; refusing deployment.");
  }
  const digest = crypto.createHash("sha256").update(Buffer.from(bytecode.slice(2), "hex")).digest("hex");
  if (digest !== APPROVED_BYTECODE_SHA256 ||
      (artifact.bytecodeSha256 !== undefined && artifact.bytecodeSha256 !== APPROVED_BYTECODE_SHA256)) {
    throw new Error("Contract artifact bytecode hash mismatch; refusing deployment.");
  }
  return artifact;
}

export function loadArtifact(primaryPath = artifactPath, fallbackPath = precompiledPath) {
  const selectedPath = fs.existsSync(primaryPath) ? primaryPath : fallbackPath;
  if (!fs.existsSync(selectedPath)) {
    throw new Error("Contract artifact is missing; compile first or restore the precompiled artifact.");
  }
  return verifyPinnedArtifact(JSON.parse(fs.readFileSync(selectedPath, "utf8")));
}

export function loadVerifiedDeploymentInputs({
  artifactLoader = loadArtifact,
  env = process.env,
} = {}) {
  const artifact = artifactLoader();
  const privateKey = env.DEPLOYER_PRIVATE_KEY?.trim();
  if (!privateKey) throw new Error("DEPLOYER_PRIVATE_KEY is required.");
  return { artifact, privateKey };
}
const outputPath = path.join(__dirname, "..", "deployments", "orderbook-1.json");
const supersededPath = path.join(__dirname, "..", "deployments", "orderbook-1.superseded-20261224.json");
const rpcUrl = process.env.ETH_RPC_URL ||
  (process.env.ALCHEMY_API_KEY
    ? `https://eth-mainnet.g.alchemy.com/v2/${process.env.ALCHEMY_API_KEY}`
    : "https://ethereum-rpc.publicnode.com");
let rpcId = 0;

async function rpc(method, params = []) {
  const response = await fetch(rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params }),
  });
  if (!response.ok) throw new Error(`Ethereum RPC HTTP ${response.status}`);
  const body = await response.json();
  if (body.error) throw new Error(`Ethereum RPC ${method}: ${body.error.message ?? "request failed"}`);
  return body.result;
}

async function waitForConfirmations(txHash, confirmations = 3) {
  let receipt = null;
  for (let attempt = 0; attempt < 180; attempt++) {
    receipt = await rpc("eth_getTransactionReceipt", [txHash]);
    if (receipt) break;
    await new Promise((resolve) => setTimeout(resolve, 5000));
  }
  if (!receipt) throw new Error(`Deployment receipt was not found; transaction hash: ${txHash}`);
  if (receipt.status !== "0x1") throw new Error(`Deployment transaction reverted; transaction hash: ${txHash}`);
  const minedBlock = BigInt(receipt.blockNumber);
  for (let attempt = 0; attempt < 180; attempt++) {
    const latest = BigInt(await rpc("eth_blockNumber"));
    if (latest - minedBlock + 1n >= BigInt(confirmations)) return receipt;
    await new Promise((resolve) => setTimeout(resolve, 5000));
  }
  throw new Error(`Deployment is not yet ${confirmations}-confirmed; transaction hash: ${txHash}`);
}

export function shouldBroadcastDeployment(env = process.env) {
  return env.EVM_ORDERBOOK_DEPLOY_BROADCAST === "true";
}

async function main() {
  const broadcastApproved = shouldBroadcastDeployment(process.env);
  if (!broadcastApproved) {
    loadArtifact();
    console.log("Dry run (default): artifact pin verified; no deployer key or RPC access.");
    return;
  }

  const { artifact, privateKey } = loadVerifiedDeploymentInputs();
  const chainId = Number(BigInt(await rpc("eth_chainId")));
  if (chainId !== CHAIN_ID) throw new Error(`Refusing deployment on chain ${chainId}; Ethereum mainnet (1) is required.`);

  const feeRecipient = process.env.EVM_ORDERBOOK_FEE_RECIPIENT?.trim();
  if (!feeRecipient || !isAddress(feeRecipient) || feeRecipient.toLowerCase() === ZeroAddress) {
    throw new Error("EVM_ORDERBOOK_FEE_RECIPIENT must be a non-zero Ethereum address.");
  }
  if (feeRecipient.toLowerCase() !== REQUIRED_WALLET.toLowerCase()) {
    throw new Error("Orderbook deployment is restricted to the configured wallet fee recipient.");
  }
  const initialRelayer = process.env.EVM_ORDERBOOK_RELAYER_ADDRESS?.trim();
  if (!initialRelayer || !isAddress(initialRelayer) || initialRelayer.toLowerCase() === ZeroAddress) {
    throw new Error("EVM_ORDERBOOK_RELAYER_ADDRESS must be the non-zero public address of the settlement relayer.");
  }
  if (initialRelayer.toLowerCase() === REQUIRED_WALLET.toLowerCase()) {
    throw new Error("The settlement relayer must be distinct from the owner/fee wallet; never put the owner key on a server.");
  }
  if (initialRelayer.toLowerCase() !== REQUIRED_RELAYER.toLowerCase()) {
    throw new Error("EVM_ORDERBOOK_RELAYER_ADDRESS must be the approved distinct relayer for this redeployment.");
  }
  // Redeployment acknowledgement: the operator must name the superseded
  // escrow (immutable feeRecipient = compromised wallet) explicitly, and
  // its archived record must be present and marked superseded. This stops
  // a silent second deployment or a deployment against the wrong history.
  const ack = process.env.EVM_ORDERBOOK_SUPERSEDED_ACK?.trim();
  if (!ack || ack.toLowerCase() !== SUPERSEDED_ESCROW.toLowerCase()) {
    throw new Error(`Set EVM_ORDERBOOK_SUPERSEDED_ACK=${SUPERSEDED_ESCROW} to acknowledge the superseded escrow before redeploying.`);
  }
  if (!fs.existsSync(supersededPath)) {
    throw new Error(`Superseded deployment record missing at ${supersededPath}; refusing redeployment.`);
  }
  const superseded = JSON.parse(fs.readFileSync(supersededPath, "utf8"));
  if (
    superseded.status !== "superseded" ||
    String(superseded.address).toLowerCase() !== SUPERSEDED_ESCROW.toLowerCase() ||
    superseded.chainId !== CHAIN_ID
  ) {
    throw new Error("Superseded deployment record does not match the acknowledged escrow; refusing redeployment.");
  }
  if (fs.existsSync(outputPath)) {
    throw new Error(`Deployment record already exists at ${outputPath}; refusing a second mainnet deployment.`);
  }
  const wallet = new Wallet(privateKey);
  if (wallet.address.toLowerCase() !== REQUIRED_WALLET.toLowerCase()) {
    throw new Error("The deployment signer must be the configured wallet. A server or relayer key cannot deploy this escrow.");
  }
  const iface = new Interface(artifact.abi);
  const factory = new ContractFactory(artifact.abi, artifact.bytecode, wallet);
  const deployRequest = await factory.getDeployTransaction(feeRecipient, FEE_BPS, initialRelayer);
  const deployData = String(deployRequest.data);
  const [nonceHex, balanceHex, gasPriceHex, estimatedGasHex] = await Promise.all([
    rpc("eth_getTransactionCount", [wallet.address, "pending"]),
    rpc("eth_getBalance", [wallet.address, "pending"]),
    rpc("eth_gasPrice"),
    rpc("eth_estimateGas", [{
      from: wallet.address,
      data: deployData,
      value: "0x0",
    }]),
  ]);
  const nonce = BigInt(nonceHex);
  const balance = BigInt(balanceHex);
  const gasPrice = BigInt(gasPriceHex);
  const gasLimit = BigInt(estimatedGasHex) * 125n / 100n;
  const maxExpectedCost = gasLimit * gasPrice;
  const minRequiredBalance = maxExpectedCost * 110n / 100n;

  console.log("Network: Ethereum mainnet (chain 1)");
  console.log(`Fee recipient: ${feeRecipient}`);
  console.log(`Owner: ${wallet.address}`);
  console.log(`Initial relayer: ${initialRelayer}`);
  console.log(`Fee: ${FEE_BPS} bps (0.1%)`);
  console.log(`Estimated gas limit: ${gasLimit.toString()}`);
  console.log(`Estimated max gas cost: ${formatEther(maxExpectedCost)} ETH`);
  if (balance < minRequiredBalance) {
    console.log(`Deployer address to fund: ${wallet.address}`);
    throw new Error("Deployer wallet does not have enough ETH to cover the estimated gas plus reserve.");
  }
  const signedTransaction = await wallet.signTransaction({
    chainId: CHAIN_ID,
    nonce,
    gasLimit,
    gasPrice,
    value: 0n,
    data: deployData,
  });
  const txHash = await rpc("eth_sendRawTransaction", [signedTransaction]);
  console.log(`Deployment transaction: ${txHash}`);
  const receipt = await waitForConfirmations(txHash, 3);
  if (!receipt.contractAddress) throw new Error(`Missing deployed address; transaction hash: ${txHash}`);

  const address = receipt.contractAddress;
  const deployedCode = await rpc("eth_getCode", [address, "latest"]);
  if (!deployedCode || deployedCode === "0x") throw new Error("Deployment receipt exists, but the address has no contract code.");
  const [feeBpsResult, feeRecipientResult, ownerResult, pausedResult, relayerResult] = await Promise.all([
    rpc("eth_call", [{ to: address, data: iface.encodeFunctionData("feeBps") }, "latest"]),
    rpc("eth_call", [{ to: address, data: iface.encodeFunctionData("feeRecipient") }, "latest"]),
    rpc("eth_call", [{ to: address, data: iface.encodeFunctionData("owner") }, "latest"]),
    rpc("eth_call", [{ to: address, data: iface.encodeFunctionData("paused") }, "latest"]),
    rpc("eth_call", [{ to: address, data: iface.encodeFunctionData("isRelayer", [initialRelayer]) }, "latest"]),
  ]);
  const deployedFeeBps = Number(iface.decodeFunctionResult("feeBps", feeBpsResult)[0]);
  const deployedFeeRecipient = iface.decodeFunctionResult("feeRecipient", feeRecipientResult)[0];
  const deployedOwner = iface.decodeFunctionResult("owner", ownerResult)[0];
  const deployedPaused = iface.decodeFunctionResult("paused", pausedResult)[0];
  const deployedRelayerAuthorised = iface.decodeFunctionResult("isRelayer", relayerResult)[0];
  if (
    deployedFeeBps !== FEE_BPS ||
    deployedFeeRecipient.toLowerCase() !== feeRecipient.toLowerCase() ||
    deployedOwner.toLowerCase() !== wallet.address.toLowerCase() ||
    deployedPaused !== true ||
    deployedRelayerAuthorised !== true
  ) {
    throw new Error(`Deployed contract configuration mismatch; address: ${address}`);
  }

  const record = {
    chainId: CHAIN_ID,
    network: "ethereum",
    address,
    feeRecipient,
    feeBps: FEE_BPS,
    owner: wallet.address,
    initialRelayer,
    supersedes: SUPERSEDED_ESCROW,
    paused: true,
    deploymentTxHash: txHash,
    deploymentBlock: Number(BigInt(receipt.blockNumber)),
    confirmations: 3,
    deployedAt: new Date().toISOString(),
  };
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  fs.writeFileSync(outputPath, `${JSON.stringify(record, null, 2)}\n`, { flag: "wx" });
  console.log(`Verified escrow address: ${address}`);
  console.log(`Deployment block: ${receipt.blockNumber}`);
  console.log(`Deployment record: ${outputPath}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error("Ethereum orderbook escrow deployment failed:", error?.shortMessage ?? error?.message ?? error);
    process.exitCode = 1;
  });
}
