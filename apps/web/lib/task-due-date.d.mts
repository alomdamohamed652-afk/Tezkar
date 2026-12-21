export function dueDateKey(value: string | Date | null | undefined): string;
export function localDateKey(date?: Date): string;
export function formatDueDate(value: string | Date | null | undefined, locale?: string): string;
export function isOverdue(value: string | Date | null | undefined, status: string, today?: string): boolean;
