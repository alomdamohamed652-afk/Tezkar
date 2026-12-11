export type RoleOption = { code: string; name: string };

export function toggleRoleCode(codes: string[] | undefined | null, code: string): string[];
export function roleSelectionSummary(codes: string[] | undefined | null, roles: RoleOption[]): string;
export function normalizedRoleCodes(codes: string[] | undefined | null): string[];
