export function insertOrderThenRecordNonce<T>(
  insertOrder: () => Promise<T>,
  recordNonce: () => void,
): Promise<T>;
