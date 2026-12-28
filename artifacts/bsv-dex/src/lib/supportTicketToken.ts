// Per-ticket capability token (R27-1). Stored only on the device that
// created the ticket; presented as a header, never in the URL.
const KEY = "orahdex_support_ticket_tokens_v1";
function load(): Record<string, string> {
  try { return JSON.parse(localStorage.getItem(KEY) ?? "{}") as Record<string, string>; }
  catch { return {}; }
}
export function saveSupportTicketToken(ticketId: number, token: string): void {
  if (!ticketId || !token) return;
  const all = load(); all[String(ticketId)] = token;
  try { localStorage.setItem(KEY, JSON.stringify(all)); } catch { /* private mode */ }
}
export function supportTicketToken(ticketId: number): string | null {
  return load()[String(ticketId)] ?? null;
}
