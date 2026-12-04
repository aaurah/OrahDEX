export type ReownNamespace = "eip155" | "solana" | "bip122";
type PickerTarget = {
  view: "Connect" | "Account";
  namespace?: ReownNamespace;
};
type SessionAdapter = {
  getAccount(namespace?: ReownNamespace): { isConnected?: boolean; caipAddress?: string } | undefined;
  getConnections(): ReadonlyMap<string, readonly { connectorId: string }[]>;
  ready?(): Promise<void>;
  confirmRecovery(): boolean | Promise<boolean>;
  clearWalletConnect(namespace: ReownNamespace): void;
  beforeOpen?(): void;
  open(target: PickerTarget): Promise<unknown>;
  disconnect(): Promise<void>;
};

const namespaces: readonly ReownNamespace[] = ["eip155", "solana", "bip122"];
function isNamespace(value: unknown): value is ReownNamespace {
  return namespaces.includes(value as ReownNamespace);
}

/**
 * Session management only: these snapshots never authorize a trade or a signer.
 * AppKit disables its Connect wallet list while ANY WalletConnect session exists,
 * including an inactive namespace. Manage healthy sessions; require consent to
 * reset inactive connection metadata after SDK restoration has completed.
 */
export function createReownConnectionFlow(adapter: SessionAdapter) {
  let disconnecting: Promise<void> | undefined;

  return {
    async open(namespace?: ReownNamespace): Promise<boolean> {
      // A disconnect can outlive the OrahDEX chooser that initiated it.
      // Read session state only after it settles; never pair over that operation.
      await disconnecting;
      await adapter.ready?.();
      adapter.beforeOpen?.();
      const connections = adapter.getConnections();
      const activeNamespace = adapter.getAccount()?.caipAddress?.split(":")[0];
      const preferred = namespace ?? (isNamespace(activeNamespace) ? activeNamespace : undefined);
      const walletConnectNamespaces = namespaces.filter(ns =>
        connections.get(ns)?.some(connection => connection.connectorId === "walletConnect"),
      );
      const connectedNamespaces = namespaces.filter(ns => adapter.getAccount(ns)?.isConnected);
      const activeSessionNamespace = preferred && connectedNamespaces.includes(preferred)
        ? preferred
        : connectedNamespaces[0];

      if (activeSessionNamespace) {
        // Account works even when Reown's remote multiWallet feature is off.
        await adapter.open({ view: "Account", namespace: activeSessionNamespace });
        return true;
      }
      if (walletConnectNamespaces.length) {
        // Undefined is still initializing, not proof of an inactive account.
        if (walletConnectNamespaces.some(ns => adapter.getAccount(ns)?.isConnected !== false)) {
          throw new Error("Wallet session is still initializing. Please try again.");
        }
        if (!await adapter.confirmRecovery()) return false;
        // Consent may take time. Do not clear a session that connected meanwhile.
        if (namespaces.some(ns => adapter.getAccount(ns)?.isConnected) ||
            walletConnectNamespaces.some(ns => adapter.getAccount(ns)?.isConnected !== false)) {
          throw new Error("Wallet session changed. Reopen the wallet picker.");
        }
        for (const ns of walletConnectNamespaces) adapter.clearWalletConnect(ns);
      }
      if (adapter.getAccount(preferred)?.isConnected) {
        await adapter.open({ view: "Account", ...(preferred ? { namespace: preferred } : {}) });
      } else {
        await adapter.open({ view: "Connect", ...(preferred ? { namespace: preferred } : {}) });
      }
      return true;
    },

    disconnect(): Promise<void> {
      if (disconnecting) return disconnecting;
      // Assign before invoking the SDK so even a synchronous throw is tracked.
      const operation = Promise.resolve().then(() => adapter.disconnect());
      disconnecting = operation;
      void operation.then(
        () => { if (disconnecting === operation) disconnecting = undefined; },
        () => { if (disconnecting === operation) disconnecting = undefined; },
      );
      return operation;
    },
  };
}
