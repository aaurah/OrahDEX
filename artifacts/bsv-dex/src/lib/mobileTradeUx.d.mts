export interface SubmitState { address?: string|null; amount:number; isSubmitting:boolean; externalUnavailable?:boolean; pairNetworkBlocked?:boolean; balanceUnavailable?:boolean; side:"buy"|"sell"; walletOrderbookAvailable?:boolean; sellGasReady?:boolean; }
export function canSubmitOrder(s:SubmitState):boolean;
export function submitBlockReason(s:SubmitState):string|null;
export const CROSS_CHAIN_ADDRESS_NOTICE:string;
export const ORDER_REVIEW_NOTICE:string;
export const EXCHANGE_READ_ONLY_NOTICE:string;
export function balanceReadState(result:{ok?:boolean;available?:number}|null|undefined):{status:"verified"|"unavailable";available:number|null};
export function shouldShowForegroundAlert(s:{visibilityState:string;dndActive:boolean;muted:boolean}):boolean;
