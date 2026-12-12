export type ProductionPreferencePatch = {
  employeeId?: string;
  shiftId?: string;
  productionTypeId?: string;
};

export function planPreferenceApplication(input: {
  applied: boolean;
  touched?: { employeeId?: boolean; shiftId?: boolean; productionTypeId?: boolean } | null;
  preferences?: { employeeId?: string; shiftId?: string; productionTypeId?: string } | null;
  fallbackProductionTypeId?: string;
}): { applied: boolean; patch: ProductionPreferencePatch };
