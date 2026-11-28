// Serialize nonce preparation through broadcast, not the confirmation wait.
let tail: Promise<unknown> = Promise.resolve();
export async function serializedSettlementSubmission<T>(submit: () => Promise<T>): Promise<T> {
  const before = tail;
  let release!: () => void;
  tail = new Promise<void>(resolve => { release = resolve; });
  await before;
  try { return await submit(); }
  finally { release(); }
}
