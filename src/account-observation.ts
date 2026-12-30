import { keychainCredentialsRef, type ConnectorInstallation } from "@regenic/connector-contract";
import { probeDingTalkCatalog } from "./probe";

/** Installations currently share the active DWS CLI identity. */
export async function observeDingTalkAccount(
  installation: ConnectorInstallation,
  probe: typeof probeDingTalkCatalog = probeDingTalkCatalog,
) {
  if (installation.status !== "enabled" || installation.credentials_ref !== keychainCredentialsRef("dingtalk-chat")) {
    return { authorization: "unknown" as const, quotas: [] };
  }
  try {
    const result = await probe({ env: process.env });
    return { authorization: result.services.dws?.ready === true ? "authenticated" as const : "unknown" as const, quotas: [] };
  } catch {
    return { authorization: "unknown" as const, quotas: [] };
  }
}
