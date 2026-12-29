export const HSTS_HEADER: string;
export function baselineSecurityHeaders(): Record<string, string>;
export function mergeSecurityHeaders(shared: unknown): Record<string, string>;
export function httpsEnforcementDecision(input?: {
  nodeEnv?: string; protocol?: string; forwardedProto?: string;
  trustProxyHops?: number; method?: string; host?: string; url?: string;
  remoteAddress?: string;
}): { action: "allow"; probe?: boolean } | { action: "redirect"; location: string } | { action: "reject"; status: number };
export function lndTransportDecision(env?: Record<string, string | undefined>):
  | { ok: true; baseUrl: string; caCert: string | undefined }
  | { ok: false; reason: string };
