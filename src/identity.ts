import { ChannelDriverError, keychainCredentialsRef, type ConnectorInstallation, type SyncSource } from "@regenic/connector-contract";
import { createHash } from "node:crypto";

const BASE = keychainCredentialsRef("dingtalk-chat");
const MARK = "~profile~";

export function profileName(value: unknown): string | undefined {
  if (value === undefined || value === "") return undefined;
  if (typeof value !== "string" || value.length > 200 || !/^[a-zA-Z0-9_][a-zA-Z0-9_.-]*:[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/.test(value)) {
    throw new ChannelDriverError("invalid_config", "Invalid CLI profile");
  }
  return value;
}

export function bindingRef(profile: string, principal: string): string {
  return BASE + ":" + createHash("sha256").update(JSON.stringify([profile, principal])).digest("hex");
}

// A legacy connection must never claim a scoped thread, even in all-conversations mode.
export function binding(row: Pick<ConnectorInstallation, "id" | "config" | "credentials_ref">) {
  const profile = profileName(row.config?.profile);
  const ref = row.credentials_ref;
  if (!profile) {
    if (ref?.startsWith(BASE + ":")) throw new ChannelDriverError("invalid_config", "Missing bound profile");
    return { profile, prefix: "", ref: undefined };
  }
  if (!ref?.startsWith(BASE + ":") || !row.id) throw new ChannelDriverError("invalid_config", "Missing identity binding");
  return { profile, prefix: MARK + encodeURIComponent(row.id).replace(/~/g, "%7E") + "~", ref };
}

export function nativeTarget(row: ConnectorInstallation, target: string): string | undefined {
  let prefix: string;
  try { prefix = binding(row).prefix; } catch { return undefined; }
  if (!prefix) return target.startsWith(MARK) ? undefined : target;
  return target.startsWith(prefix) ? target.slice(prefix.length) || undefined : undefined;
}

/** A catalog may contain historical rows. Only remount this connection's native stream. */
export function ownMembers<T extends { stream_key: string; thread_id?: string; installation_id?: string }>(
  row: ConnectorInstallation, members: readonly T[],
): T[] {
  const { prefix } = binding(row);
  return members.filter(member => {
    if (member.installation_id && member.installation_id !== row.id) return false;
    if (!member.thread_id) return !prefix;
    if (!member.thread_id.startsWith("dingtalk:")) return false;
    const target = nativeTarget(row, member.thread_id.slice("dingtalk:".length));
    return target && (!prefix || member.stream_key === "chat:" + target);
  });
}

export function scopedDirectory(row: ConnectorInstallation, source: SyncSource): SyncSource {
  const { prefix } = binding(row);
  if (!prefix || !source.listDirectory) return source;
  return {
    async listDirectory(cursor) {
      const page = await source.listDirectory!(cursor);
      return { ...page, members: page.members.map(member => ({
        ...member, thread_id: "dingtalk:" + prefix + member.stream_key.slice("chat:".length),
      })) };
    },
  };
}
