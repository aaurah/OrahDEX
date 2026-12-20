import React, {
  createContext,
  useContext,
  useState,
  useCallback,
  useEffect,
  useRef,
  ReactNode,
} from "react";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { AppState, Platform } from "react-native";
import * as LocalAuthentication from "expo-local-authentication";
import * as Crypto from "expo-crypto";
import * as SecureStore from "expo-secure-store";
import { derivePin, equalHash } from "@/lib/pin-crypto";
import { apiRequest } from "@/lib/query-client";

export type WalletNetwork = "bsv" | "evm";

export interface ConnectedWallet {
  address: string;
  provider: string;
  network: WalletNetwork;
  balance?: string;
  /** M06: restored/persisted addresses are watch-only until ownership is
   *  re-verified in-session. Never authorise spending from this state. */
  watchOnly?: boolean;
}

export interface ExchangeBalance {
  asset: string;
  free: number;
  locked: number;
  total: number;
  available: number;
  valueUSD: number;
  price: number;
  change24hPercent: number;
  pnl24h: number;
}

interface WalletContextType {
  securityReady: boolean;
  securityError: string | null;
  balanceError: string | null;
  balanceUpdatedAt: number | null;
  pinLockoutUntil: number;
  wallet: ConnectedWallet | null;
  isConnecting: boolean;
  connect: (wallet: ConnectedWallet) => void;
  disconnect: () => void;
  // Exchange balances
  exchangeBalances: ExchangeBalance[];
  isLoadingBalances: boolean;
  totalValueUSD: number;
  totalPnlPercent: number;
  refreshBalance: () => Promise<void>;
  // PIN / security
  pinEnabled: boolean;
  isLocked: boolean;
  hasBiometrics: boolean;
  biometricsEnabled: boolean;
  setPin: (pin: string) => Promise<void>;
  verifyPin: (pin: string) => Promise<boolean>;
  clearPin: () => Promise<void>;
  unlock: () => void;
  lock: () => void;
  toggleBiometrics: (enabled: boolean) => Promise<void>;
  authenticateWithBiometrics: () => Promise<boolean>;
}

const STORAGE_KEYS = {
  WALLET: "aura_wallet",
  PIN_HASH: "aura_pin_hash",
  PIN_SALT: "aura_pin_salt",
  PIN_ENABLED: "aura_pin_enabled",
  BIOMETRICS_ENABLED: "aura_biometrics_enabled",
} as const;

const SECURE_PIN = "orahdex.pin.v2";
const SECURE_ATTEMPTS = "orahdex.pin.attempts";
type PinRecord = { hash: string; salt: string; algorithm: "legacy" | "pbkdf2"; biometrics: boolean };
async function readProtected(key: string) {
  return Platform.OS === "web" ? AsyncStorage.getItem(key) : SecureStore.getItemAsync(key);
}
async function writeProtected(key: string, value: string) {
  if (Platform.OS === "web") await AsyncStorage.setItem(key, value);
  else await SecureStore.setItemAsync(key, value, { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY });
}
async function deleteProtected(key: string) {
  if (Platform.OS === "web") await AsyncStorage.removeItem(key);
  else await SecureStore.deleteItemAsync(key);
}

const COIN_COLORS: Record<string, string> = {
  BSV: "#EAB308", BTC: "#F97316", ETH: "#8B5CF6", SOL: "#06B6D4",
  USDT: "#22C55E", USDC: "#3B82F6", XRP: "#3B82F6", BNB: "#EAB308",
};

export function getCoinColor(asset: string): string {
  return COIN_COLORS[asset] ?? "#A78BFA";
}

/**
 * Derives a PIN hash using 100 000 rounds of SHA-256 (poor-man's PBKDF2).
 * Each round includes the round index and the salt to prevent pre-computation.
 * expo-crypto provides a native SHA-256 implementation; the iteration count
 * makes brute-forcing all 1 000 000 six-digit PINs non-trivial even with
 * physical device access.
 */
async function hashPin(pin: string, salt: string): Promise<string> {
  let current = `${pin}:${salt}`;
  const ROUNDS = 100_000;
  for (let i = 0; i < ROUNDS; i++) {
    current = await Crypto.digestStringAsync(
      Crypto.CryptoDigestAlgorithm.SHA256,
      `${current}:${i}:${salt}`,
    );
  }
  return current;
}

function genSalt(): string {
  // Use Crypto.getRandomValues for a high-entropy salt
  const bytes = new Uint8Array(16);
  Crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

const WalletContext = createContext<WalletContextType>({
  securityReady: false,
  securityError: null,
  balanceError: null,
  balanceUpdatedAt: null,
  pinLockoutUntil: 0,
  wallet: null,
  isConnecting: false,
  connect: () => {},
  disconnect: () => {},
  exchangeBalances: [],
  isLoadingBalances: false,
  totalValueUSD: 0,
  totalPnlPercent: 0,
  refreshBalance: async () => {},
  pinEnabled: false,
  isLocked: false,
  hasBiometrics: false,
  biometricsEnabled: false,
  setPin: async () => {},
  verifyPin: async () => false,
  clearPin: async () => {},
  unlock: () => {},
  lock: () => {},
  toggleBiometrics: async () => {},
  authenticateWithBiometrics: async () => false,
});

export function WalletProvider({ children }: { children: ReactNode }) {
  const [securityReady, setSecurityReady] = useState(false);
  const [securityError, setSecurityError] = useState<string | null>(null);
  const [balanceError, setBalanceError] = useState<string | null>(null);
  const [balanceUpdatedAt, setBalanceUpdatedAt] = useState<number | null>(null);
  const [pinLockoutUntil, setPinLockoutUntil] = useState(0);
  const pinRecord = useRef<PinRecord | null>(null);
  const failedAttempts = useRef({ count: 0, until: 0 });
  const authenticating = useRef(false);
  const verifying = useRef(false);
  const balanceGeneration = useRef(0);
  const [wallet, setWallet] = useState<ConnectedWallet | null>(null);
  const [isConnecting] = useState(false);
  const [exchangeBalances, setExchangeBalances] = useState<ExchangeBalance[]>([]);
  const [isLoadingBalances, setIsLoadingBalances] = useState(false);
  const [totalValueUSD, setTotalValueUSD] = useState(0);
  const [totalPnlPercent, setTotalPnlPercent] = useState(0);
  const [pinEnabled, setPinEnabled] = useState(false);
  const [pinHash, setPinHash] = useState<string | null>(null);
  const [pinSalt, setPinSalt] = useState<string | null>(null);
  const [isLocked, setIsLocked] = useState(false);
  const [hasBiometrics, setHasBiometrics] = useState(false);
  const [biometricsEnabled, setBiometricsEnabled] = useState(false);

  // Keep a ref so AppState listener can read current wallet without stale closure
  const walletRef = useRef<ConnectedWallet | null>(null);
  const pinEnabledRef = useRef(false);

  // Detect device biometric capability once
  useEffect(() => {
    if (Platform.OS === "web") return;
    LocalAuthentication.hasHardwareAsync().then((has) => {
      if (has) LocalAuthentication.isEnrolledAsync().then(setHasBiometrics);
    }).catch(() => setHasBiometrics(false));
  }, []);

  // Hydrate persisted state on mount
  useEffect(() => {
    (async () => {
      const [rawWallet, storedHash, storedSalt, storedPinEnabled, storedBio] =
        await Promise.all([
          AsyncStorage.getItem(STORAGE_KEYS.WALLET),
          AsyncStorage.getItem(STORAGE_KEYS.PIN_HASH),
          AsyncStorage.getItem(STORAGE_KEYS.PIN_SALT),
          AsyncStorage.getItem(STORAGE_KEYS.PIN_ENABLED),
          AsyncStorage.getItem(STORAGE_KEYS.BIOMETRICS_ENABLED),
        ]);

      let record: PinRecord | null = null;
      const secure = await readProtected(SECURE_PIN);
      if (secure) {
        record = JSON.parse(secure);
        if (!record?.hash || !record.salt || !["legacy", "pbkdf2"].includes(record.algorithm)) {
          throw new Error("App lock data is invalid. Protection has not been disabled.");
        }
      } else if (storedPinEnabled === "true") {
        if (!storedHash || !storedSalt) throw new Error("App lock data is incomplete.");
        record = { hash: storedHash, salt: storedSalt, algorithm: "legacy", biometrics: storedBio === "true" };
        await writeProtected(SECURE_PIN, JSON.stringify(record));
      }
      if (record) {
        pinRecord.current = record;
        setPinHash(record.hash);
        setPinSalt(record.salt);
        setPinEnabled(true);
        pinEnabledRef.current = true;
        setBiometricsEnabled(record.biometrics);
        setIsLocked(true);
        const attempts = await readProtected(SECURE_ATTEMPTS);
        if (attempts) {
          const parsed = JSON.parse(attempts);
          if (!Number.isFinite(parsed.count) || !Number.isFinite(parsed.until)) throw new Error("App lock attempt data is invalid.");
          failedAttempts.current = parsed;
          setPinLockoutUntil(parsed.until);
        }
        await Promise.all([STORAGE_KEYS.PIN_HASH, STORAGE_KEYS.PIN_SALT].map(key => AsyncStorage.removeItem(key)));
      }
      if (rawWallet) {
        try {
          const w: ConnectedWallet = JSON.parse(rawWallet);
          if (w.provider === "aura-wallet") {
            // Old native "wallets" were demo addresses without private keys.
            // Remove only this known synthetic provider; preserve external
            // wallet sessions and all unrelated app data.
            await AsyncStorage.removeItem(STORAGE_KEYS.WALLET);
            setWallet(null);
            walletRef.current = null;
          } else {
            const restored = { ...w, watchOnly: true };
            setWallet(restored);
            walletRef.current = restored;
          }
        } catch {
          // corrupted storage — ignore
        }
      }
    })().catch(() => setSecurityError("Could not read protected app-lock storage. Restart the app; protection has not been disabled."))
      .finally(() => setSecurityReady(true));
  }, []);

  // Auto-lock when app goes to background
  useEffect(() => {
    const sub = AppState.addEventListener("change", (state) => {
      if (state === "background" && pinEnabledRef.current && !authenticating.current) {
        setIsLocked(true);
      }
    });
    return () => sub.remove();
  }, []);

  // Fetch exchange balance from the API server
  const refreshBalance = useCallback(async () => {
    const w = walletRef.current;
    if (!w) return;
    const generation = balanceGeneration.current;
    setIsLoadingBalances(true);
    try {
      const r = await apiRequest(`/api/portfolio?walletAddress=${encodeURIComponent(w.address)}`);
      if (generation === balanceGeneration.current && walletRef.current?.address === w.address) {
        const data = await r.json();
        if (generation !== balanceGeneration.current) return;
        setExchangeBalances(data.balances ?? []);
        setTotalValueUSD(data.totalValueUSD ?? 0);
        setTotalPnlPercent(data.totalPnlPercent ?? 0);
        setBalanceError(null);
        setBalanceUpdatedAt(Date.now());
      }
    } catch (error) {
      if (generation === balanceGeneration.current) setBalanceError(error instanceof Error ? error.message : "Balance refresh failed.");
    } finally {
      if (generation === balanceGeneration.current) setIsLoadingBalances(false);
    }
  }, []);

  // Re-fetch whenever wallet changes
  useEffect(() => {
    if (wallet) {
      walletRef.current = wallet;
      refreshBalance();
    } else {
      setExchangeBalances([]);
      setTotalValueUSD(0);
      setTotalPnlPercent(0);
    }
  }, [wallet, refreshBalance]);

  const connect = useCallback((w: ConnectedWallet) => {
    balanceGeneration.current++;
    setExchangeBalances([]);
    setBalanceError(null);
    setBalanceUpdatedAt(null);
    setWallet(w);
    walletRef.current = w;
    AsyncStorage.setItem(STORAGE_KEYS.WALLET, JSON.stringify(w));
  }, []);

  const disconnect = useCallback(() => {
    balanceGeneration.current++;
    setWallet(null);
    walletRef.current = null;
    setExchangeBalances([]);
    setTotalValueUSD(0);
    setTotalPnlPercent(0);
    setBalanceError(null);
    setBalanceUpdatedAt(null);
    setIsLoadingBalances(false);
    AsyncStorage.removeItem(STORAGE_KEYS.WALLET);
    // Disconnecting a wallet must not turn off device app-lock protection.
  }, []);

  const setPin = useCallback(async (pin: string) => {
    const salt = genSalt();
    const hash = await derivePin(pin, salt);
    const record: PinRecord = { hash, salt, algorithm: "pbkdf2", biometrics: false };
    await writeProtected(SECURE_PIN, JSON.stringify(record));
    await writeProtected(SECURE_ATTEMPTS, JSON.stringify({ count: 0, until: 0 }));
    pinRecord.current = record;
    failedAttempts.current = { count: 0, until: 0 };
    setPinLockoutUntil(0);
    setBiometricsEnabled(false);
    setPinHash(hash);
    setPinSalt(salt);
    setPinEnabled(true);
    pinEnabledRef.current = true;
    setIsLocked(false);
    await Promise.all([STORAGE_KEYS.PIN_HASH, STORAGE_KEYS.PIN_SALT, STORAGE_KEYS.PIN_ENABLED, STORAGE_KEYS.BIOMETRICS_ENABLED].map(key => AsyncStorage.removeItem(key)));
  }, []);

  const verifyPin = useCallback(
    async (pin: string): Promise<boolean> => {
      if (verifying.current || failedAttempts.current.until > Date.now()) return false;
      const record = pinRecord.current;
      if (!record || !pinHash || !pinSalt || !/^\d{6}$/.test(pin)) return false;
      verifying.current = true;
      try {
        const candidate = record.algorithm === "legacy" ? await hashPin(pin, pinSalt) : await derivePin(pin, pinSalt);
        const valid = equalHash(candidate, pinHash);
        if (!valid) {
          const count = failedAttempts.current.until > 0 && failedAttempts.current.until <= Date.now()
            ? 1 : failedAttempts.current.count + 1;
          const until = count >= 5 ? Date.now() + 30_000 : 0;
          failedAttempts.current = { count, until };
          await writeProtected(SECURE_ATTEMPTS, JSON.stringify({ count, until }));
          setPinLockoutUntil(until);
          return false;
        }
        if (record.algorithm === "legacy") {
          const salt = genSalt();
          const hash = await derivePin(pin, salt);
          const upgraded = { ...record, hash, salt, algorithm: "pbkdf2" as const };
          await writeProtected(SECURE_PIN, JSON.stringify(upgraded));
          pinRecord.current = upgraded;
          setPinHash(hash);
          setPinSalt(salt);
        }
        failedAttempts.current = { count: 0, until: 0 };
        await writeProtected(SECURE_ATTEMPTS, JSON.stringify(failedAttempts.current));
        setPinLockoutUntil(0);
        return true;
      } finally { verifying.current = false; }
    },
    [pinHash, pinSalt]
  );

  const clearPin = useCallback(async () => {
    if (Platform.OS === "web") throw new Error("Use the native app to remove app-lock protection.");
    authenticating.current = true;
    try {
      const result = await LocalAuthentication.authenticateAsync({ promptMessage: "Authorize removing the OrahDEX app lock", disableDeviceFallback: false });
      if (!result.success) throw new Error("Device authentication is required. App lock is unchanged.");
      await deleteProtected(SECURE_PIN);
      await deleteProtected(SECURE_ATTEMPTS);
    } finally { authenticating.current = false; }
    pinRecord.current = null;
    setPinEnabled(false);
    pinEnabledRef.current = false;
    setPinHash(null);
    setPinSalt(null);
    setIsLocked(false);
    setBiometricsEnabled(false);
    await Promise.all([
      AsyncStorage.removeItem(STORAGE_KEYS.PIN_HASH),
      AsyncStorage.removeItem(STORAGE_KEYS.PIN_SALT),
      AsyncStorage.setItem(STORAGE_KEYS.PIN_ENABLED, "false"),
    ]);
  }, []);

  const unlock = useCallback(() => setIsLocked(false), []);

  const lock = useCallback(() => {
    if (pinEnabledRef.current) setIsLocked(true);
  }, []);

  const toggleBiometrics = useCallback(async (enabled: boolean) => {
    const record = pinRecord.current;
    if (!record || !pinEnabledRef.current) throw new Error("Set an app PIN first.");
    if (Platform.OS === "web") throw new Error("Biometric app lock requires Android or iOS.");
    if (enabled && (!(await LocalAuthentication.hasHardwareAsync()) || !(await LocalAuthentication.isEnrolledAsync()))) {
      throw new Error("Enroll a fingerprint or face in your device settings first.");
    }
    if (authenticating.current) throw new Error("Authentication is already open.");
    authenticating.current = true;
    try {
      const result = await LocalAuthentication.authenticateAsync({
        promptMessage: enabled ? "Enable biometric app unlock" : "Disable biometric app unlock",
        disableDeviceFallback: !enabled ? false : true,
        biometricsSecurityLevel: "strong",
      });
      if (!result.success) throw new Error("Authentication cancelled. Settings unchanged.");
      const next = { ...record, biometrics: enabled };
      await writeProtected(SECURE_PIN, JSON.stringify(next));
      pinRecord.current = next;
      setBiometricsEnabled(enabled);
    } finally { authenticating.current = false; }
  }, []);

  const authenticateWithBiometrics = useCallback(async (): Promise<boolean> => {
    if (Platform.OS === "web" || !pinRecord.current?.biometrics || authenticating.current || failedAttempts.current.until > Date.now()) return false;
    authenticating.current = true;
    try {
      const result = await LocalAuthentication.authenticateAsync({
        promptMessage: "Authenticate to unlock Orah DEX",
        fallbackLabel: "Use PIN",
        cancelLabel: "Cancel",
        disableDeviceFallback: true,
        biometricsSecurityLevel: "strong",
      });
      return result.success && AppState.currentState === "active";
    } catch {
      return false;
    } finally { authenticating.current = false; }
  }, []);

  return (
    <WalletContext.Provider
      value={{
        securityReady,
        securityError,
        balanceError,
        balanceUpdatedAt,
        pinLockoutUntil,
        wallet,
        isConnecting,
        connect,
        disconnect,
        exchangeBalances,
        isLoadingBalances,
        totalValueUSD,
        totalPnlPercent,
        refreshBalance,
        pinEnabled,
        isLocked,
        hasBiometrics,
        biometricsEnabled,
        setPin,
        verifyPin,
        clearPin,
        unlock,
        lock,
        toggleBiometrics,
        authenticateWithBiometrics,
      }}
    >
      {children}
    </WalletContext.Provider>
  );
}

export const useWallet = () => useContext(WalletContext);
