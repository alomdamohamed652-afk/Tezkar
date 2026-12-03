import type {ReactNode} from "react";
import {AdminGate} from "../../components/admin-gate";

export default function SettingsLayout({children}: {children: ReactNode}) {
  return <AdminGate active="/settings">{children}</AdminGate>;
}
