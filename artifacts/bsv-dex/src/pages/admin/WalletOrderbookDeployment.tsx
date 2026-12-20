import { adminFetch } from "@/lib/adminFetch";
import { useState } from "react";
import { useAccount, useWalletClient } from "wagmi";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { createPublicClient, http, type Abi, type Hex } from "viem";
import { AlertTriangle, Download, ExternalLink, LoaderCircle, Wallet } from "lucide-react";
import { orderbookEscrowArtifact } from "@/generated-contract-artifacts/orderbookEscrow";

const FEE_WALLET = "0xEEEB1f1e14532E81151BF01355ef237AFAD47F15";
const ORDERBOOK_FEE_BPS = 10;

const DEPLOYABLE_NETWORKS = [
  { chainId: 56, name: "BNB Chain", explorer: "https://bscscan.com", rpc: "https://bsc-rpc.publicnode.com" },
  { chainId: 137, name: "Polygon", explorer: "https://polygonscan.com", rpc: "https://polygon-bor-rpc.publicnode.com" },
  { chainId: 8453, name: "Base", explorer: "https://basescan.org", rpc: "https://base-rpc.publicnode.com" },
  { chainId: 42161, name: "Arbitrum One", explorer: "https://arbiscan.io", rpc: "https://arbitrum-one-rpc.publicnode.com" },
  { chainId: 10, name: "Optimism", explorer: "https://optimistic.etherscan.io", rpc: "https://optimism-rpc.publicnode.com" },
  { chainId: 43114, name: "Avalanche C-Chain", explorer: "https://snowtrace.io", rpc: "https://avalanche-c-chain-rpc.publicnode.com" },
  { chainId: 324, name: "zkSync Era", explorer: "https://explorer.zksync.io", rpc: "https://mainnet.era.zksync.io" },
  { chainId: 59144, name: "Linea", explorer: "https://lineascan.build", rpc: "https://rpc.linea.build" },
  { chainId: 534352, name: "Scroll", explorer: "https://scrollscan.com", rpc: "https://rpc.scroll.io" },
  { chainId: 1329, name: "Sei EVM", explorer: "https://seitrace.com", rpc: "https://evm-rpc.sei-apis.com" },
  { chainId: 130, name: "Unichain", explorer: "https://uniscan.xyz", rpc: "https://mainnet.unichain.org" },
  { chainId: 11155111, name: "Sepolia testnet", explorer: "https://sepolia.etherscan.io", rpc: "https://ethereum-sepolia-rpc.publicnode.com" },
] as const;

function downloadArtifact() {
  const data = JSON.stringify({
    contractName: orderbookEscrowArtifact.contractName,
    sourceName: orderbookEscrowArtifact.sourceName,
    abi: orderbookEscrowArtifact.abi,
    bytecode: orderbookEscrowArtifact.bytecode,
  }, null, 2);
  const url = URL.createObjectURL(new Blob([data], { type: "application/json" }));
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = "OrahDEXOrderbookEscrow-artifact.json";
  anchor.click();
  URL.revokeObjectURL(url);
}

export function WalletOrderbookDeployment() {
  const account = useAccount();
  const wallet = useWalletClient();
  const queryClient = useQueryClient();
  const registryQuery = useQuery({
    queryKey: ["admin-exchange-contract-registry"],
    queryFn: async () => {
      const response = await adminFetch("/api/admin/contracts/registry");
      if (!response.ok) throw new Error("Could not read the contract registry.");
      return response.json() as Promise<{ records: Array<{ chainId: number | null; contractType: string; address: string | null }> }>;
    },
  });
  const [chainId, setChainId] = useState<number>(56);
  const [initialRelayer, setInitialRelayer] = useState("");
  const [acknowledged, setAcknowledged] = useState(false);
  const [deploymentHash, setDeploymentHash] = useState("");
  const [deployedAddress, setDeployedAddress] = useState("");
  const [error, setError] = useState("");
  const [deploying, setDeploying] = useState(false);
  const selectedNetwork = DEPLOYABLE_NETWORKS.find((network) => network.chainId === chainId)!;
  const hasRequestedWallet = account.address?.toLowerCase() === FEE_WALLET.toLowerCase();
  const isCorrectChain = account.chainId === chainId;
  const alreadyRecorded = registryQuery.data?.records.some((record) =>
    record.chainId === chainId && record.contractType === "orderbook-escrow" && Boolean(record.address),
  ) ?? false;
  const relayerValid = /^0x[a-fA-F0-9]{40}$/.test(initialRelayer.trim()) &&
    !/^0x0{40}$/i.test(initialRelayer.trim()) &&
    initialRelayer.trim().toLowerCase() !== FEE_WALLET.toLowerCase();
  const canDeploy = Boolean(registryQuery.isSuccess && wallet.data && hasRequestedWallet && isCorrectChain && acknowledged && relayerValid && !deploying && !alreadyRecorded);

  const deploy = async () => {
    if (!wallet.data || !account.address || !hasRequestedWallet || !isCorrectChain || !acknowledged || !relayerValid) return;
    setError("");
    setDeploymentHash("");
    setDeployedAddress("");
    setDeploying(true);
    try {
      const hash = await wallet.data.deployContract({
        abi: orderbookEscrowArtifact.abi as Abi,
        bytecode: orderbookEscrowArtifact.bytecode as Hex,
        args: [FEE_WALLET, ORDERBOOK_FEE_BPS, initialRelayer.trim()],
        account: account.address,
      });
      setDeploymentHash(hash);
      const publicClient = createPublicClient({ transport: http(selectedNetwork.rpc, { retryCount: 0, timeout: 30_000 }) });
      const receipt = await publicClient.waitForTransactionReceipt({ hash, timeout: 180_000 });
      if (receipt.status !== "success" || !receipt.contractAddress) {
        throw new Error("The wallet transaction did not produce a deployed contract address.");
      }
      setDeployedAddress(receipt.contractAddress);

      const registryResponse = await adminFetch("/api/admin/contracts/registry");
      const registryBody = await registryResponse.json();
      if (!registryResponse.ok || !Array.isArray(registryBody.records)) {
        throw new Error("Contract deployed, but the Admin registry could not be loaded. Save the address manually.");
      }
      const recordId = `orderbook-escrow-${chainId}`;
      const nextRecords = registryBody.records.map((record: Record<string, unknown>) =>
        record.id === recordId
          ? {
              ...record,
              address: receipt.contractAddress,
              deployer: account.address,
              feeRecipient: FEE_WALLET,
              feeBps: ORDERBOOK_FEE_BPS,
              deploymentTxHash: hash,
              deploymentBlock: Number(receipt.blockNumber),
              explorerUrl: `${selectedNetwork.explorer}/address/${receipt.contractAddress}`,
              verificationStatus: "needs_verification",
              verificationDetails: "Deployed from the connected wallet. Run the read-only verification check before any route is enabled.",
              lastVerifiedAt: null,
              notes: "Wallet-signed deployment. This entry does not activate orderbook trading.",
            }
          : record,
      );
      const saveResponse = await adminFetch("/api/admin/contracts/registry", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ records: nextRecords }),
      });
      const saveBody = await saveResponse.json();
      if (!saveResponse.ok) {
        throw new Error("Contract deployed, but saving its Admin record failed. Copy the address and transaction hash below.");
      }
      const verificationResponse = await adminFetch("/api/admin/contracts/registry/verify", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: recordId }),
      });
      if (!verificationResponse.ok) {
        setError("Contract deployed and saved. The automatic read-only verification did not complete; keep trading disabled until it passes.");
      }
      await queryClient.invalidateQueries({ queryKey: ["admin-exchange-contract-registry"] });
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Wallet deployment failed.");
    } finally {
      setDeploying(false);
    }
  };

  return (
    <div className="rounded-xl border border-border bg-background/50 p-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <div className="flex items-center gap-2">
            <Wallet size={16} className="text-primary" />
            <h4 className="font-semibold">Wallet-signed EVM orderbook deployment</h4>
          </div>
          <p className="mt-1 max-w-3xl text-xs leading-5 text-muted-foreground">
            Deploys only when the connected wallet is the requested fee wallet, which becomes contract owner. Enter the public address of the separate settlement relayer: only authorised relayers can settle, and the owner can pause settlement or rotate relayers without touching escrowed funds. No private key is sent to the server. A successful deployment is saved here but does not enable trading.
          </p>
        </div>
        <button onClick={downloadArtifact} className="inline-flex items-center gap-2 rounded-lg border border-border px-3 py-2 text-xs hover:bg-white/5">
          <Download size={14} /> Export ABI + bytecode
        </button>
      </div>

      <div className="mt-4 grid gap-3 md:grid-cols-[1fr_1fr_auto] md:items-end">
        <label className="block space-y-1.5">
          <span className="text-xs text-muted-foreground">Target EVM network</span>
          <select value={chainId} onChange={(event) => { setChainId(Number(event.target.value)); setAcknowledged(false); }} className="w-full rounded-lg border border-border bg-card px-3 py-2 text-sm">
            {DEPLOYABLE_NETWORKS.map((network) => <option key={network.chainId} value={network.chainId}>{network.name} · {network.chainId}</option>)}
          </select>
        </label>
        <div className="rounded-lg border border-border bg-card px-3 py-2">
          <div className="text-[11px] text-muted-foreground">Fixed fee recipient · {ORDERBOOK_FEE_BPS} bps</div>
          <div className="mt-1 break-all font-mono text-xs">{FEE_WALLET}</div>
        </div>
        <label className="block space-y-1.5">
          <span className="text-xs text-muted-foreground">Initial settlement relayer (public address)</span>
          <input
            value={initialRelayer}
            onChange={(event) => { setInitialRelayer(event.target.value); setAcknowledged(false); }}
            placeholder="0x…"
            className="w-full rounded-lg border border-border bg-card px-3 py-2 font-mono text-xs"
          />
          {initialRelayer.trim() && !relayerValid && (
            <span className="block text-xs text-amber-300">
              Enter a non-zero relayer address distinct from the owner/fee wallet.
            </span>
          )}
        </label>
        <button
          onClick={() => void deploy()}
          disabled={!canDeploy}
          className="inline-flex items-center justify-center gap-2 rounded-lg bg-primary px-4 py-2.5 text-sm font-semibold text-primary-foreground disabled:cursor-not-allowed disabled:opacity-40"
        >
          {deploying ? <LoaderCircle size={15} className="animate-spin" /> : <Wallet size={15} />}
          {deploying ? "Waiting for wallet…" : "Deploy from wallet"}
        </button>
      </div>

      <div className="mt-3 space-y-2">
        <div className="text-xs text-muted-foreground">
          Connected: {account.address ? <span className="font-mono text-foreground">{account.address}</span> : "No EVM wallet"} · chain {account.chainId ?? "—"}
        </div>
        {!hasRequestedWallet && (
          <div className="text-xs text-amber-300">Connect the configured fee wallet to deploy. Another wallet cannot be used for this contract.</div>
        )}
        {hasRequestedWallet && !isCorrectChain && (
          <div className="text-xs text-amber-300">Switch the connected wallet to {selectedNetwork.name} (chain {chainId}) before deploying.</div>
        )}
        {alreadyRecorded && (
          <div className="text-xs text-amber-300">An orderbook escrow address is already saved for this network. Verify or edit that record instead of deploying a duplicate.</div>
        )}
        {registryQuery.isError && (
          <div className="text-xs text-red-300">The registry could not be loaded, so deployment is disabled to prevent a duplicate contract.</div>
        )}
        <label className="flex items-start gap-2 rounded-lg border border-amber-500/20 bg-amber-500/5 p-3 text-xs text-amber-100">
          <input type="checkbox" checked={acknowledged} onChange={(event) => setAcknowledged(event.target.checked)} className="mt-0.5 accent-amber-400" />
          <span>
            I understand this sends an irreversible contract-creation transaction on {selectedNetwork.name}. The contract sets a permanent {ORDERBOOK_FEE_BPS} bps fee to the wallet above. I will review the wallet’s gas and transaction confirmation.
          </span>
        </label>
      </div>

      {deploymentHash && (
        <div className="mt-3 rounded-lg border border-emerald-500/20 bg-emerald-500/5 p-3 text-xs">
          <div className="font-medium text-emerald-200">Deployment transaction</div>
          <div className="mt-1 break-all font-mono">{deploymentHash}</div>
          <a className="mt-1 inline-flex items-center gap-1 text-emerald-300 hover:underline" href={`${selectedNetwork.explorer}/tx/${deploymentHash}`} target="_blank" rel="noreferrer">
            Open explorer <ExternalLink size={12} />
          </a>
          {deployedAddress && <div className="mt-2 break-all font-mono">Contract: {deployedAddress}</div>}
        </div>
      )}
      {error && <div className="mt-3 flex items-start gap-2 rounded-lg border border-red-500/20 bg-red-500/5 p-3 text-xs text-red-200"><AlertTriangle size={14} className="mt-0.5 shrink-0" />{error}</div>}
    </div>
  );
}
