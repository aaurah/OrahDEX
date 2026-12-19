export const MAX_IMAGE_URL_CHARS: number;
export function validateImageUrl(raw: unknown): { ok: boolean; value?: string | null; error?: string };
export function socialPostContext(fields: Record<string, unknown>): Record<string, unknown>;
export function socialCommentContext(fields: {
  postId?: unknown;
  content?: unknown;
  display_name?: unknown;
}): Record<string, unknown>;
