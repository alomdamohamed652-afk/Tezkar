export const ORDER_STATUS_TRANSITIONS: Record<string, string[]>;
export function allowedStatusTargets(status: string): string[];
export function canChangeStatus(status: string): boolean;
export const ORDER_STATUS_OPTIONS: Array<{ value: string; label: string }>;
export function statusOptionsFor(status: string): Array<{ value: string; label: string; disabled: boolean }>;
