import { binding } from "./identity";
import { verifyDwsProfile } from "./dingtalk-cli";
import { keychainCredentialsRef, type ConnectorInstallation } from "@regenic/connector-contract";
import { probeDingTalkCatalog } from "./probe";

/** Verify the stored binding or probe the shared login for legacy installations. */
export async function observeDingTalkAccount(
  installation: ConnectorInstallation,
  probe: typeof probeDingTalkCatalog = probeDingTalkCatalog,
) {
  if (installation.status !== "enabled") return { authorization: "unknown" as const, quotas: [] };
  if (installation.config?.profile) {
    try {
      const { profile, ref } = binding(installation);
      await verifyDwsProfile({ profile, expectedRef: ref, env: process.env });
      return { authorization: "authenticated" as const, quotas: [] };
    } catch {
      return { authorization: "unknown" as const, quotas: [] };
    }
  }
  if (installation.credentials_ref !== keychainCredentialsRef("dingtalk-chat")) {
    return { authorization: "unknown" as const, quotas: [] };
  }
  try {
    const result = await probe({ env: process.env });
    return { authorization: result.services.dws?.ready === true ? "authenticated" as const : "unknown" as const, quotas: [] };
  } catch {
    return { authorization: "unknown" as const, quotas: [] };
  }
}
