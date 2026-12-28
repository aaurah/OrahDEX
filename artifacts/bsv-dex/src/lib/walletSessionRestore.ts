/**
 * Silent wallet-session restore after page refresh.
 *
 * AppKit must keep `enableReconnect` enabled: in @reown/appkit 1.8.x,
 * `enableReconnect: false` does not mean "do not auto-restore" — it actively
 * disconnects and deletes the stored WalletConnect session on every page
 * load, so the wallet shows disconnected after every refresh. AppKit's own
 * sync path only reads the stored session's accounts; it does not navigate
 * via a wallet universal link. The duplicate wagmi reconnect-on-mount path
 * stays disabled in production-main.tsx.
 *
 * This helper runs after AppKit is ready (connectors are added async during
 * AppKit init, so checking earlier can see an empty connector list) and only
 * reconnects connectors that report `isAuthorized()` — already-granted
 * injected accounts or a live WalletConnect session in storage. No new
 * pairing URI is created, so no wallet popup/deeplink can occur. An expired
 * or revoked session reports "no-session" and connected state is never
 * faked; the user reconnects with one explicit Connect tap.
 */

export type WalletRestoreStatus =
  | "restored"
  | "no-session"
  | "address-mismatch"
  | "unavailable";

export type RestoreConnector = {
  id: string;
  type?: string;
  isAuthorized(): Promise<boolean>;
};

export type WalletRestoreAdapter<C extends RestoreConnector = RestoreConnector> = {
  /** Resolves when AppKit init (incl. async connector registration) settled. */
  ready(): Promise<unknown>;
  /** Currently connected wagmi address, if any. */
  getConnectedAddress(): string | null | undefined;
  connectors(): readonly C[];
  reconnect(connectors: C[]): Promise<unknown>;
  /** Persisted address the restored session must match, when known. */
  expectedAddress?: string | null;
  readyTimeoutMs?: number;
  connectorTimeoutMs?: number;
};

function sameAddress(a: string | null | undefined, b: string | null | undefined): boolean {
  return !!a && !!b && a.toLowerCase() === b.toLowerCase();
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | null> {
  return Promise.race([
    promise,
    new Promise<null>((resolve) => setTimeout(() => resolve(null), ms)),
  ]);
}

/** WalletConnect first, then injected/EIP-6963, then anything else. */
function connectorRank(connector: RestoreConnector): number {
  if (connector.id === "walletConnect") return 0;
  if (connector.type === "injected" || connector.id === "injected") return 1;
  return 2;
}

export async function restoreWalletSession<C extends RestoreConnector>(
  adapter: WalletRestoreAdapter<C>,
): Promise<WalletRestoreStatus> {
  const readyTimeoutMs = adapter.readyTimeoutMs ?? 8000;
  const connectorTimeoutMs = adapter.connectorTimeoutMs ?? 4000;
  try {
    const ready = await withTimeout(
      Promise.resolve().then(() => adapter.ready()),
      readyTimeoutMs,
    );
    if (ready === null) return "unavailable";

    const expected = adapter.expectedAddress ?? null;
    const connected = adapter.getConnectedAddress();
    if (connected) {
      return !expected || sameAddress(connected, expected)
        ? "restored"
        : "address-mismatch";
    }

    const candidates = [...adapter.connectors()]
      .sort((a, b) => connectorRank(a) - connectorRank(b));
    const authorized: C[] = [];
    for (const connector of candidates) {
      try {
        const ok = await withTimeout(
          Promise.resolve().then(() => connector.isAuthorized()),
          connectorTimeoutMs,
        );
        if (ok) authorized.push(connector);
      } catch { /* not authorized / provider unavailable */ }
    }
    if (!authorized.length) return "no-session";

    await adapter.reconnect(authorized);
    const restored = adapter.getConnectedAddress();
    if (!restored) return "no-session";
    if (expected && !sameAddress(restored, expected)) return "address-mismatch";
    return "restored";
  } catch {
    return "unavailable";
  }
}
