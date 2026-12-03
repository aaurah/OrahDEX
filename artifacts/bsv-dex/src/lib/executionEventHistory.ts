export interface SequencedEvidence {
  sequence: number;
  stage: string;
  status: "verified" | "pending" | "failed" | "neutral";
  source: string;
  txHash?: string | null;
  detail?: string | null;
}

/** Replays are merged by server sequence, never timestamp or arrival order. */
export function mergeExecutionHistory<T extends SequencedEvidence>(current: T[], incoming: T[]): T[] {
  const bySequence = new Map<number, T>();
  for (const event of [...current, ...incoming]) {
    if (Number.isSafeInteger(event.sequence) && event.sequence > 0) bySequence.set(event.sequence, event);
  }
  return [...bySequence.values()].sort((a, b) => a.sequence - b.sequence);
}

/** A later failed/unknown/noncanonical observation withdraws earlier green proof. */
export function currentExecutionEvidence<T extends SequencedEvidence>(events: T[]): T[] {
  const ordered = mergeExecutionHistory([], events);
  const latest = new Map<string, T>();
  for (const event of ordered) {
    if (event.source === "chain_receipt" && event.txHash) latest.set(event.txHash.toLowerCase(), event);
  }
  return ordered.map(event => {
    const recent = event.txHash ? latest.get(event.txHash.toLowerCase()) : undefined;
    if (event.source === "chain_receipt" && event.status === "verified" &&
        recent && recent.sequence > event.sequence && recent.status !== "verified") {
      return { ...event, status: "neutral" as const,
        detail: `Historical evidence — later chain observation #${recent.sequence} no longer verifies this receipt. ${event.detail ?? ""}` };
    }
    return event;
  });
}
