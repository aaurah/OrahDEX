export interface AdminWalletChallenge {
  walletAddress: string;
  nonce: string;
  message: string;
  expiresAt: number;
}

const DEFAULT_MAX_ENTRIES = 10_000;
const DEFAULT_MAX_PER_WALLET = 20;

export class AdminWalletChallengeStore {
  #entries = new Map<string, AdminWalletChallenge>();
  #maxEntries: number;
  #maxPerWallet: number;

  constructor(maxEntries = DEFAULT_MAX_ENTRIES, maxPerWallet = DEFAULT_MAX_PER_WALLET) {
    if (!Number.isSafeInteger(maxEntries) || maxEntries < 1 ||
        !Number.isSafeInteger(maxPerWallet) || maxPerWallet < 1) {
      throw new Error("Admin wallet challenge limits must be positive safe integers.");
    }
    this.#maxEntries = maxEntries;
    this.#maxPerWallet = maxPerWallet;
  }

  issue(walletAddress: string, nonce: string, message: string, expiresAt: number): void {
    this.sweep();
    const wallet = walletAddress.toLowerCase();
    if (!/^0x[0-9a-f]{40}$/.test(wallet) || !nonce || !message || !Number.isFinite(expiresAt)) {
      throw new Error("Admin wallet challenge is invalid.");
    }
    if (this.#entries.has(nonce)) throw new Error("Admin wallet challenge nonce already exists.");
    const count = [...this.#entries.values()].filter((entry) => entry.walletAddress === wallet).length;
    if (count >= this.#maxPerWallet) {
      throw new Error("Too many active wallet sign-in challenges. Use one already issued or wait for expiry.");
    }
    if (this.#entries.size >= this.#maxEntries) {
      throw new Error("Admin wallet challenge capacity is full. Try again after active challenges expire.");
    }
    this.#entries.set(nonce, { walletAddress: wallet, nonce, message, expiresAt });
  }

  forWallet(walletAddress: string): Array<[string, AdminWalletChallenge]> {
    this.sweep();
    const wallet = walletAddress.toLowerCase();
    return [...this.#entries.entries()].filter(([, entry]) => entry.walletAddress === wallet);
  }

  consume(nonce: string, walletAddress: string): boolean {
    this.sweep();
    const entry = this.#entries.get(nonce);
    if (!entry || entry.walletAddress !== walletAddress.toLowerCase()) return false;
    this.#entries.delete(nonce);
    return true;
  }

  sweep(now = Date.now()): void {
    for (const [nonce, entry] of this.#entries) {
      if (entry.expiresAt < now) this.#entries.delete(nonce);
    }
  }

  clear(): void {
    this.#entries.clear();
  }
}
