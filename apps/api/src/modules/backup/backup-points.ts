// Restore points: at most 2 full snapshots in the backup database. A third snapshot replaces the
// oldest one only after the operator confirms (PIN + typed confirmation). Nothing is deleted automatically.
export const MAX_RESTORE_POINTS = 2;

export type RestorePoint = { id: string; schemaName: string; createdAt: Date };
export type NewPointPlan = { action: "create" } | { action: "replace_oldest"; oldest: RestorePoint; requiresConfirmation: true };

export function planNewRestorePoint(existing: RestorePoint[]): NewPointPlan {
  if (existing.length < MAX_RESTORE_POINTS) return { action: "create" };
  const oldest = [...existing].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())[0]!;
  return { action: "replace_oldest", oldest, requiresConfirmation: true };
}

export function snapshotSchemaName(now = new Date()): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return "snapshot_" + now.getUTCFullYear() + p(now.getUTCMonth() + 1) + p(now.getUTCDate()) + "_" + p(now.getUTCHours()) + p(now.getUTCMinutes()) + p(now.getUTCSeconds());
}
