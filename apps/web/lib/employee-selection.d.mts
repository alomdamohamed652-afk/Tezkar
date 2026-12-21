export type EmployeeOption = { id: string; code: string; full_name: string };

export function normalizeEmployeeSearch(text: string | null | undefined): string;
export function filterEmployees<T extends { code?: string | null; full_name?: string | null }>(
  employees: T[] | undefined | null,
  query: string
): T[];
export function toggleEmployeeId(ids: string[] | undefined | null, id: string): string[];
