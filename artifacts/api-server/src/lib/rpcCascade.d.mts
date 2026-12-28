export const RPC_PROVIDER_TIMEOUT_MS: number;
export const RPC_RATE_LIMIT_COOLDOWN_MS: number;
export const RPC_TOTAL_DEADLINE_MS: number;
export const RPC_MAX_RESPONSE_BYTES: number;
export const RPC_MAX_ATTEMPTS: number;
export const RPC_MAX_CONCURRENT: number;
export const RPC_ATTESTATION_TTL_MS: number;
export const RPC_QUARANTINE_TTL_MS: number;
export const RPC_TRANSIENT_COOLDOWN_MS: number;
export const SOLANA_MAINNET_GENESIS_HASH: string;
export interface RpcProvider { name: string; url: string; }
export interface CascadeResult {
  status: number; body: unknown; provider: string;
  attempts: string[]; skipped: string[];
}
export function configuredRpcProvider(chainId: number, env?: Record<string, string | undefined>): RpcProvider | null;
export function publicRpcProvider(chainId: number, env?: Record<string, string | undefined>): RpcProvider | null;
export function endpointIdentity(raw: string): string;
export function withPublicProvider(chainId: number, providers: RpcProvider[], env?: Record<string, string | undefined>): RpcProvider[];
export function withPublicSolanaProvider(providers: RpcProvider[], env?: Record<string, string | undefined>): RpcProvider[];
export function withConfiguredProvider(chainId: number, providers: RpcProvider[], env?: Record<string, string | undefined>): RpcProvider[];
export function chainIdentityResponse(chainId?: number, body?: unknown): null;
export function readBoundedBody(response: unknown, maxBytes: number, abort?: () => void): Promise<string>;
export function readBoundedJson(response: unknown, maxBytes: number, abort?: () => void): Promise<unknown>;
export function parseChainAttestation(args: {
  status: number; data: unknown; expectedChainId?: number | null;
  expectedGenesisHash?: string | null; requestId: string;
}): { verdict: "match" | "wrong" | "transient"; reason?: string };
export interface CascadeOptions {
  expectedChainId?: number | null;
  expectedGenesisHash?: string | null;
}
export function createRpcCascade(options?: {
  fetchImpl?: typeof fetch; now?: () => number; timeoutMs?: number;
  cooldownMs?: number; deadlineMs?: number; maxResponseBytes?: number;
  maxAttempts?: number; maxConcurrent?: number;
  attestationTtlMs?: number; quarantineTtlMs?: number; transientCooldownMs?: number;
  onEvent?: (event: { type: string; provider: string; status?: number; errorName?: string; reason?: string }) => void;
}): {
  cascadeRpc: (scope: string, providers: RpcProvider[], body: unknown,
    options?: CascadeOptions) => Promise<CascadeResult>;
  cascadeHttp: (scope: string, providers: RpcProvider[], pathAndQuery: string,
    options?: CascadeOptions) => Promise<CascadeResult>;
  cooldownUntil: Map<string, number>;
  quarantined: Set<string>;
  attestedUntil: Map<string, number>;
  quarantinedUntil: Map<string, number>;
};
