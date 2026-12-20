export const CREATOR_PROFILE_FIELDS: string[];
export function creatorProfileFieldsError(fields: unknown): string | null;
export function creatorProfileUpdateContext(
  fields: Record<string, string | null | undefined> | null | undefined,
): Record<string, unknown>;
export function creatorProfileDeleteContext(confirm: unknown): { confirm: string | null };
export function creatorProfileContextError(context: unknown): string | null;
