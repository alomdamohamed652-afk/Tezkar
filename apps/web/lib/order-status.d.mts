export const ORDER_STATUS_TRANSITIONS: Record<string, string[]>;
export function allowedStatusTargets(status: string): string[];
export function canChangeStatus(status: string): boolean;
