import { create } from 'zustand';
import { persist } from 'zustand/middleware';

export type WalletNetwork = 'bsv' | 'bsv-test' | 'evm' | 'sol' | 'btc' | 'tron' | 'bch' | 'xrp' | 'ltc' | 'doge';

export interface ConnectedWallet {
  address: string;
  provider: string;
  network: WalletNetwork;
  chainId?: number;
  balance?: string;
}

export interface LinkedNetworkWallet {
  address: string;
  provider: string;
  /** Public-address links can be viewed but cannot sign or switch the active wallet. */
  watchOnly: boolean;
}

export type TxStatus = 'pending' | 'confirmed' | 'failed' | 'dropped';

export interface PendingTx {
  hash: string;
  chainId: number;
  label: string;
  status: TxStatus;
  confirmations: number;
  requiredConfirmations: number;
  timestamp: number;
  explorerUrl: string;
  blockNumber?: number;
}

interface WalletState {
  address: string | null;
  provider: string | null;
  network: WalletNetwork | null;
  chainId: number | null;
  balance: string | null;
  isConnecting: boolean;
  pendingTxs: PendingTx[];

  /** Auto-provisioned EVM address for BSV-wallet users (custodial sub-account). */
  internalEvmAddress: string | null;
  /** Auto-provisioned BSV address for EVM-wallet users (custodial sub-account).
   *  For HD-wallet users this is the BIP44 m/44'/236'/0'/0/0 BSV address. */
  internalBsvAddress: string | null;
  /** BCH CashAddr — either derived from the custodial key or from m/44'/145'/0'/0/0. */
  internalBchAddress: string | null;
  /** BTC address for HD-wallet users (m/44'/0'/0'/0/0 — different from BSV path). */
  internalBtcAddress: string | null;
  /** SOL address for HD-wallet users (SLIP-0010 ed25519 m/44'/501'/0'/0' — Phantom-compatible). */
  internalSolAddress: string | null;
  /** XRP address for HD-wallet users (m/44'/144'/0'/0/0 — secp256k1, XRP Base58 alphabet). */
  internalXrpAddress: string | null;
  /** LTC address for HD-wallet users (m/44'/2'/0'/0/0 — P2PKH version 0x30, starts with "L"). */
  internalLtcAddress: string | null;
  /** DOGE address for HD-wallet users (m/44'/3'/0'/0/0 — P2PKH version 0x1E, starts with "D"). */
  internalDogeAddress: string | null;
  /** TRON address for HD-wallet users (same secp256k1 key as EVM, Tron Base58Check 0x41 prefix → "T…"). */
  internalTronAddress: string | null;
  /** Chain-specific wallet sessions/links; distinct from displayed derived or watch-only addresses. */
  networkConnections: Partial<Record<WalletNetwork, LinkedNetworkWallet>>;
  /**
   * Owner binding for custodial internal addresses provisioned explicitly
   * (signed request). internalBsv/Btc/Bch belong to internalBsvWalletOwner
   * (an EVM address); the custodial internalEvmAddress belongs to
   * internalEvmWalletOwner (a BSV address). Null means seed-derived/legacy
   * addresses, which keep the existing one-seed-one-profile behaviour.
   * A different owner connecting clears the previous owner's custodial
   * addresses so they are never shown or used for the wrong wallet.
   */
  internalBsvWalletOwner: string | null;
  internalEvmWalletOwner: string | null;

  /** True when the connected wallet is a hardware device (Ledger, Trezor, etc.) */
  isHardwareWallet: boolean;
  /** Which hardware wallet family is connected */
  hardwareWalletType: "ledger" | "trezor" | "keystone" | "gridplus" | null;
  /** BIP-44 derivation path used to select the hardware wallet account */
  hardwareWalletPath: string | null;

  connect: (wallet: ConnectedWallet) => void;
  disconnect: () => void;
  setConnecting: (connecting: boolean) => void;
  setBalance: (balance: string | null) => void;
  setHardwareWallet: (type: "ledger" | "trezor" | "keystone" | "gridplus" | null, path?: string | null) => void;
  /** Unconfirmed (mempool) BSV in BSV units — set by useBsvBalance, 0 when none. */
  bsvUnconfirmed: number;
  setBsvUnconfirmed: (v: number) => void;
  setInternalEvmAddress: (addr: string | null) => void;
  setInternalBsvAddress: (addr: string | null) => void;
  setInternalBchAddress: (addr: string | null) => void;
  setInternalBtcAddress: (addr: string | null) => void;
  setInternalSolAddress: (addr: string | null) => void;
  setInternalXrpAddress: (addr: string | null) => void;
  setInternalLtcAddress: (addr: string | null) => void;
  setInternalDogeAddress: (addr: string | null) => void;
  setInternalTronAddress: (addr: string | null) => void;
  setNetworkConnection: (network: WalletNetwork, connection: LinkedNetworkWallet | null) => void;
  setInternalBsvWalletOwner: (owner: string | null) => void;
  setInternalEvmWalletOwner: (owner: string | null) => void;
  /** Switch the active network for multi-chain wallets (HD/passkey). */
  switchNetworkType: (network: WalletNetwork) => void;
  /**
   * Update ONLY the EVM chainId — used by ChainSwitcherDropdown so it never
   * wipes internal addresses the way connect() does.
   */
  switchChain: (chainId: number) => void;

  addPendingTx: (tx: PendingTx) => void;
  updateTx: (hash: string, update: Partial<PendingTx>) => void;
  removeTx: (hash: string) => void;
  clearConfirmedTxs: () => void;

  /**
   * Increment this counter to signal all balance hooks to re-fetch on-chain
   * balances immediately (e.g. after a trade or liquidity action settles).
   */
  balanceRefreshKey: number;
  triggerBalanceRefresh: () => void;
}

const BLOCK_EXPLORER_URLS: Record<number, string> = {
  1:      "https://etherscan.io/tx/",
  56:     "https://bscscan.com/tx/",
  137:    "https://polygonscan.com/tx/",
  42161:  "https://arbiscan.io/tx/",
  10:     "https://optimistic.etherscan.io/tx/",
  8453:   "https://basescan.org/tx/",
  59144:  "https://lineascan.build/tx/",
  324:    "https://explorer.zksync.io/tx/",
  534352: "https://scrollscan.com/tx/",
  5000:   "https://explorer.mantle.xyz/tx/",
  43114:  "https://snowtrace.io/tx/",
  250:    "https://ftmscan.com/tx/",
  25:     "https://cronoscan.com/tx/",
};

export function getTxExplorerUrl(hash: string, chainId: number): string {
  const base = BLOCK_EXPLORER_URLS[chainId] ?? "https://etherscan.io/tx/";
  return `${base}${hash}`;
}

export const useWalletStore = create<WalletState>()(
  persist(
    (set) => ({
      address: null,
      provider: null,
      network: null,
      chainId: null,
      balance: null,
      isConnecting: false,
      pendingTxs: [],
      internalEvmAddress: null,
      internalBsvAddress: null,
      internalBchAddress: null,
      internalBtcAddress: null,
      internalSolAddress: null,
      internalXrpAddress: null,
      internalLtcAddress: null,
      internalDogeAddress: null,
      internalTronAddress: null,
      networkConnections: {},
      internalBsvWalletOwner: null,
      internalEvmWalletOwner: null,
      balanceRefreshKey: 0,
      bsvUnconfirmed: 0,
      isHardwareWallet:   false,
      hardwareWalletType: null,
      hardwareWalletPath: null,

      connect: (wallet) =>
        set((s) => {
          const sameProvider = s.provider === wallet.provider;
          const sameAddress  = s.address  === wallet.address;
          const sameNetwork  = s.network  === wallet.network;
          const isNetworkSwitchOnSameWallet = sameProvider && sameAddress && !sameNetwork;

          // Seed-derived internal addresses belong to the user's Orah HD seed phrase.
          // They must survive cross-wallet sessions (MetaMask, WalletConnect, ThirdWeb,
          // chain switches) so getNftProfileAddress() always returns the same stable
          // address — "one seed phrase, one profile".
          //
          // Clear them ONLY when a genuinely new Orah seed is connecting: the
          // orah-wallet provider with a different primary BSV address.  Every other
          // connect() call (external wallet, network switch, same-wallet reconnect)
          // leaves the seed internals intact.
          const isNewOrahSeed = wallet.provider === "orah-wallet" && !sameAddress;

          // When an external EVM wallet (MetaMask, WalletConnect/Reown, etc.) connects,
          // update internalEvmAddress to the new address so that network-tab round-trips
          // (e.g. BSV→EVM) always restore the correct external wallet address rather than
          // a stale address from a previous session or custodial sub-account.
          // For orah-wallet the internalEvmAddress is set separately via setInternalEvmAddress
          // (provisioned by the OrahLink custodial flow) so we never overwrite it here.
          const newInternalEvmAddress = isNewOrahSeed
            ? null
            : (wallet.network === 'evm' && wallet.provider !== 'orah-wallet'
                ? wallet.address
                : s.internalEvmAddress);

          // Custodial internal addresses are bound to the owner that signed
          // for them. A different EVM owner must never inherit the previous
          // owner's BSV/BTC/BCH sub-account addresses (and vice versa for
          // the custodial EVM address of a BSV owner). Seed-derived
          // addresses (owner null) are untouched.
          const bsvOwnerMismatch = !!s.internalBsvWalletOwner &&
            wallet.network === 'evm' &&
            s.internalBsvWalletOwner.toLowerCase() !== wallet.address.toLowerCase();
          const evmOwnerMismatch = !!s.internalEvmWalletOwner &&
            (wallet.network === 'bsv' || wallet.network === 'bsv-test') &&
            s.internalEvmWalletOwner !== wallet.address;
          const externalEvmConnect = wallet.network === 'evm' && wallet.provider !== 'orah-wallet';

          return {
            address:   wallet.address,
            provider:  wallet.provider,
            network:   wallet.network,
            chainId:   wallet.chainId ?? null,
            balance:   isNetworkSwitchOnSameWallet ? null : (wallet.balance ?? null),
            isConnecting: false,
            internalEvmAddress:  evmOwnerMismatch ? null : newInternalEvmAddress,
            internalBsvAddress:  isNewOrahSeed || bsvOwnerMismatch ? null : s.internalBsvAddress,
            internalBchAddress:  isNewOrahSeed || bsvOwnerMismatch ? null : s.internalBchAddress,
            internalBtcAddress:  isNewOrahSeed || bsvOwnerMismatch ? null : s.internalBtcAddress,
            internalBsvWalletOwner: isNewOrahSeed || bsvOwnerMismatch ? null : s.internalBsvWalletOwner,
            internalEvmWalletOwner: isNewOrahSeed || evmOwnerMismatch || externalEvmConnect
              ? null : s.internalEvmWalletOwner,
            internalSolAddress:  isNewOrahSeed ? null : s.internalSolAddress,
            internalXrpAddress:  isNewOrahSeed ? null : s.internalXrpAddress,
            internalLtcAddress:  isNewOrahSeed ? null : s.internalLtcAddress,
            internalDogeAddress: isNewOrahSeed ? null : s.internalDogeAddress,
            internalTronAddress: isNewOrahSeed ? null : s.internalTronAddress,
            networkConnections: {
              ...(isNewOrahSeed ? {} : (s.networkConnections ?? {})),
              [wallet.network]: {
                address: wallet.address,
                provider: wallet.provider,
                watchOnly: false,
              },
            },
          };
        }),

      disconnect: () =>
        set((s) => {
          const networkConnections = { ...(s.networkConnections ?? {}) };
          if (s.provider === "reown") {
            for (const [network, connection] of Object.entries(networkConnections)) {
              if (connection?.provider === "reown") delete networkConnections[network as WalletNetwork];
            }
          } else if (
            s.network &&
            s.provider !== "orah-wallet" &&
            networkConnections[s.network]?.provider === s.provider
          ) {
            delete networkConnections[s.network];
          }
          return {
          address: null,
          provider: null,
          network: null,
          chainId: null,
          balance: null,
          isConnecting: false,
          networkConnections,
          // Intentionally keep all internal*Address fields — they are derived from
          // the user's seed phrase and must persist through disconnect so that the
          // NFT profile address stays stable ("one seed, one profile").  They are
          // only reset when a genuinely new Orah seed is connected (see connect()).
          isHardwareWallet:   false,
          hardwareWalletType: null,
          hardwareWalletPath: null,
          };
        }),

      setConnecting: (isConnecting) => set({ isConnecting }),
      setBalance: (balance) => set({ balance }),
      setHardwareWallet: (type, path = null) => set({ isHardwareWallet: !!type, hardwareWalletType: type, hardwareWalletPath: path ?? null }),
      setBsvUnconfirmed: (bsvUnconfirmed) => set({ bsvUnconfirmed }),
      setInternalEvmAddress:  (internalEvmAddress)  => set({ internalEvmAddress }),
      setInternalBsvAddress:  (internalBsvAddress)  => set({ internalBsvAddress }),
      setInternalBchAddress:  (internalBchAddress)  => set({ internalBchAddress }),
      setInternalBtcAddress:  (internalBtcAddress)  => set({ internalBtcAddress }),
      setInternalSolAddress:  (internalSolAddress)  => set({ internalSolAddress }),
      setInternalXrpAddress:  (internalXrpAddress)  => set({ internalXrpAddress }),
      setInternalLtcAddress:  (internalLtcAddress)  => set({ internalLtcAddress }),
      setInternalDogeAddress: (internalDogeAddress) => set({ internalDogeAddress }),
      setInternalTronAddress: (internalTronAddress) => set({ internalTronAddress }),
      setInternalBsvWalletOwner: (internalBsvWalletOwner) => set({ internalBsvWalletOwner }),
      setInternalEvmWalletOwner: (internalEvmWalletOwner) => set({ internalEvmWalletOwner }),
      setNetworkConnection: (network, connection) =>
        set((s) => {
          const networkConnections = { ...(s.networkConnections ?? {}) };
          if (connection) networkConnections[network] = connection;
          else delete networkConnections[network];
          return { networkConnections };
        }),

      /**
       * switchChain — update ONLY the EVM chainId.
       * Does NOT touch address, provider, network, or any internal addresses.
       * Use this for EVM chain switching to avoid triggering re-provisioning.
       */
      switchChain: (chainId) => set({ chainId, balance: null }),

      switchNetworkType: (network) =>
        set((s) => {
          const linked = s.networkConnections?.[network];
          if (linked?.watchOnly) return {};
          // For each network type, the "authoritative" address is either the
          // stored internal address OR the current live address if that network
          // is already active. This lets native wallets (SOL, BTC, BCH, XRP, LTC
          // connected directly) round-trip through other networks and come back.
          const evmAddr  = s.internalEvmAddress  ?? (s.network === 'evm'                               ? s.address : null);
          const bsvAddr  = s.internalBsvAddress   ?? (s.network === 'bsv' || s.network === 'bsv-test'  ? s.address : null);
          const solAddr  = s.internalSolAddress   ?? (s.network === 'sol'                               ? s.address : null);
          const btcAddr  = s.internalBtcAddress   ?? (s.network === 'btc'                               ? s.address : null);
          const bchAddr  = s.internalBchAddress   ?? (s.network === 'bch'                               ? s.address : null);
          const xrpAddr  = s.internalXrpAddress   ?? (s.network === 'xrp'                               ? s.address : null);
          const ltcAddr  = s.internalLtcAddress   ?? (s.network === 'ltc'                               ? s.address : null);
          const dogeAddr = s.internalDogeAddress  ?? (s.network === 'doge'                              ? s.address : null);
          const tronAddr = s.internalTronAddress  ?? (s.network === 'tron'                              ? s.address : null);

          let newAddress: string | null = linked?.address ?? null;
          if (!newAddress && s.provider === 'orah-wallet') {
            if (network === 'evm')       newAddress = evmAddr;
            if (network === 'bsv')       newAddress = bsvAddr;
            if (network === 'bsv-test')  newAddress = bsvAddr; // same keypair, testnet params
            if (network === 'btc')       newAddress = btcAddr;
            if (network === 'sol')       newAddress = solAddr;
            if (network === 'bch')       newAddress = bchAddr;
            if (network === 'xrp')       newAddress = xrpAddr;
            if (network === 'ltc')       newAddress = ltcAddr;
            if (network === 'doge')      newAddress = dogeAddr;
            if (network === 'tron')      newAddress = tronAddr;
          }
          if (!newAddress && network === s.network) newAddress = s.address;
          if (!newAddress) return {}; // no address available for this network — no-op
          return {
            network,
            address: newAddress,
            balance: null,
            chainId: null,
            provider: linked?.provider ?? s.provider,
            // Persist all known addresses so round-trips always work
            internalEvmAddress:  evmAddr,
            internalBsvAddress:  bsvAddr,
            internalSolAddress:  solAddr,
            internalBtcAddress:  btcAddr,
            internalBchAddress:  bchAddr,
            internalXrpAddress:  xrpAddr,
            internalLtcAddress:  ltcAddr,
            internalDogeAddress: dogeAddr,
            internalTronAddress: tronAddr,
          };
        }),

      triggerBalanceRefresh: () =>
        set((s) => ({ balanceRefreshKey: s.balanceRefreshKey + 1 })),

      addPendingTx: (tx) =>
        set((s) => ({ pendingTxs: [tx, ...s.pendingTxs.slice(0, 9)] })),

      updateTx: (hash, update) =>
        set((s) => ({
          pendingTxs: s.pendingTxs.map((tx) =>
            tx.hash === hash ? { ...tx, ...update } : tx
          ),
        })),

      removeTx: (hash) =>
        set((s) => ({ pendingTxs: s.pendingTxs.filter((tx) => tx.hash !== hash) })),

      clearConfirmedTxs: () =>
        set((s) => ({
          pendingTxs: s.pendingTxs.filter((tx) => tx.status === 'pending'),
        })),
    }),
    {
      name: 'orah-wallet',
      // v1: strip the `balance` field from any previously-persisted state.
      // Before the non-custodial refactor the store held an internal-ledger balance
      // (e.g. 1,472 ETH) that must never be shown to users again.
      // `balance` is always derived from on-chain polling (useEvmBalances / useBsvBalance)
      // so there is no reason to persist it at all.
      version: 2,
      migrate: (persisted: any, version: number) => {
        const { balance: _dropped, ...rest } = persisted ?? {};
        if (version < 2) {
          const networkConnections: Partial<Record<WalletNetwork, LinkedNetworkWallet>> = {};
          const provider = typeof rest.provider === "string" ? rest.provider : "";
          const activeNetwork = rest.network as WalletNetwork | null;
          const activeAddress = typeof rest.address === "string" ? rest.address : null;
          if (activeNetwork && activeAddress) {
            networkConnections[activeNetwork] = {
              address: activeAddress,
              provider,
              watchOnly: false,
            };
          }
          if (provider === "orah-wallet") {
            const addresses: Partial<Record<WalletNetwork, string | null>> = {
              evm: rest.internalEvmAddress,
              bsv: rest.internalBsvAddress,
              btc: rest.internalBtcAddress,
              bch: rest.internalBchAddress,
              sol: rest.internalSolAddress,
              tron: rest.internalTronAddress,
              xrp: rest.internalXrpAddress,
              ltc: rest.internalLtcAddress,
              doge: rest.internalDogeAddress,
            };
            for (const [network, address] of Object.entries(addresses)) {
              if (address) {
                networkConnections[network as WalletNetwork] = {
                  address,
                  provider: "orah-wallet",
                  watchOnly: false,
                };
              }
            }
          }
          return { ...rest, balance: null, networkConnections };
        }
        return {
          ...rest, balance: null, networkConnections: rest.networkConnections ?? {},
          internalBsvWalletOwner: rest.internalBsvWalletOwner ?? null,
          internalEvmWalletOwner: rest.internalEvmWalletOwner ?? null,
        };
      },
      partialize: (state) => {
        // Exclude `balance` from storage — it is always fetched live on mount.
        const { balance: _b, ...rest } = state as any;
        return rest;
      },
    }
  )
);
