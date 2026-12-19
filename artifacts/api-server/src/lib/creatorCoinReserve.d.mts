export function calcBuy(vBsv: number, vTok: number, bsvIn: number): {
  tokensOut: number; newVBsv: number; newVTok: number; fee: number; pricePerToken: number;
};
export function calcSell(vBsv: number, vTok: number, tokensIn: number): {
  bsvOut: number; newVBsv: number; newVTok: number; fee: number; pricePerToken: number;
};
export function assertReserveInvariant(p: {
  vBsv: number; vTok: number; newVBsv: number; newVTok: number; bsvOut?: number;
}): void;
export function createKeyedMutex(): {
  run<T>(key: string, fn: () => Promise<T>): Promise<T>;
  readonly size: number;
};
