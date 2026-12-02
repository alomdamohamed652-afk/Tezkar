export type BulkRow={id:string;name:string;amount?:number;reason?:string};
export type BulkOpts={paymentDate:string;paymentMethod:string;settlementSource:"CURRENT_CUSTODY"|"PREVIOUS_CUSTODY";custodyEmployeeId:string;reference:string;notes:string};
export function payloadKey(parts:Array<string|number|null|undefined>):Promise<string>;
export function classifyItems(items:Array<{id:string;employee_name:string;approval_status?:string;period_status?:string;net_amount:string|number;remaining_amount:string|number}>,periodStatus?:string):{toPay:BulkRow[];skipped:BulkRow[]};
export function isBulkPayRunning():boolean;
export function runBulkPay(a:{fetchItems:()=>Promise<Array<{id:string;employee_name:string;net_amount:string|number;remaining_amount:string|number}>>;payItem:(id:string,body:Record<string,unknown>)=>Promise<{replayed?:boolean}|undefined|void>;opts:BulkOpts}):Promise<{busy:boolean;paid:BulkRow[];skipped:BulkRow[];failed:BulkRow[]}>;
