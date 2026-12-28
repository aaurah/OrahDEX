export const RPC_PROVIDER_TIMEOUT_MS: number;
export const RPC_RATE_LIMIT_COOLDOWN_MS: number;
export const RPC_TOTAL_DEADLINE_MS: number;
export const RPC_MAX_RESPONSE_BYTES: number;
export const RPC_MAX_ATTEMPTS: number;
export const RPC_MAX_CONCURRENT: number;
export interface RpcProvider { name: string; url: string; }
export interface CascadeResult {
  status: number; body: unknown; provider: string;
  attempts: string[]; skipped: string[];
}
export function configuredRpcProvider(chainId: number, env?: Record<string, string | undefined>): RpcProvider | null;
export function publicRpcProvider(chainId: number, env?: Record<string, string | undefined>): RpcProvider | null;
export function withPublicProvider(chainId: number, providers: RpcProvider[], env?: Record<string, string | undefined>): RpcProvider[];
export function withConfiguredProvider(chainId: number, providers: RpcProvider[], env?: Record<string, string | undefined>): RpcProvider[];
export function chainIdentityResponse(chainId?: number, body?: unknown): null;
export function createRpcCascade(options?: {
  fetchImpl?: typeof fetch; now?: () => number; timeoutMs?: number;
  cooldownMs?: number; deadlineMs?: number; maxResponseBytes?: number;
  maxAttempts?: number; maxConcurrent?: number;
  onEvent?: (event: { type: string; provider: string; status?: number; errorName?: string }) => void;
}): {
  cascadeRpc: (scope: string, providers: RpcProvider[], body: unknown,
    options?: { expectedChainId?: number | null }) => Promise<CascadeResult>;
  cooldownUntil: Map<string, number>;
  quarantined: Set<string>;
};
