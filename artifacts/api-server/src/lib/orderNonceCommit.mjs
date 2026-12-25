export async function insertOrderThenRecordNonce(insertOrder, recordNonce) {
  const inserted = await insertOrder();
  recordNonce();
  return inserted;
}
