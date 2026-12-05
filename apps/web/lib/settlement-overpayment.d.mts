export type DistributionWeight={key:string;value:number};
export type DistributionPart={key:string;amount:number};
export type OrderWeight={orderId:string;orderCode?:string;orderName?:string;remaining:number|string};
export type OrderBornePart={orderId:string;orderCode:string;orderName:string;amount:number};
export type OrderBornePreview={covered:number;excess:number;canDistribute:boolean;parts:OrderBornePart[]};
export function distributeProportionally(total:number,weights:DistributionWeight[]):DistributionPart[];
export function orderBornePreview(input:{amount:number|string;limit:number;orders:OrderWeight[]}):OrderBornePreview|null;
