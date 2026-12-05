import type {ReactNode} from "react";
import {AdminGate} from "../../components/admin-gate";

export default function SystemBackupLayout({children}: {children: ReactNode}) {
  return <AdminGate active="/settings">{children}</AdminGate>;
}
