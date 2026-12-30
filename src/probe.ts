import { createHash } from "node:crypto";
import { missingRecentCommand, spawnDwsProcess } from "./dingtalk-cli";
import type { ConnectorCatalogServiceState } from "@regenic/connector-contract";
import { probeDwsAuth, type DwsRunOptions } from "./dingtalk-client";

const PROBE_TTL_MS = 20_000;
const cache = new Map<string, { at: number; installed: boolean; authenticated: boolean; outdated: boolean }>();
const spawnIds = new WeakMap<NonNullable<DwsRunOptions["spawn"]>, number>();
let nextSpawnId = 1;

export async function probeDingTalkCatalog(input: {
  env: NodeJS.ProcessEnv;
  command?: string;
  profile?: string;
  spawn?: DwsRunOptions["spawn"];
  now?: () => number;
}): Promise<{
  services: Record<string, ConnectorCatalogServiceState>;
}> {
  const now = input.now?.() ?? Date.now();
  for (const [key, entry] of cache) {
    if (now - entry.at >= PROBE_TTL_MS) {
      cache.delete(key);
    }
  }
  const key = probeCacheKey(input);
  let result = cache.get(key);
  if (!result) {
    const probe = await probeDwsAuth({
      command: input.command ?? input.env.REGENIC_DWS_CLI,
      env: input.env,
      spawn: input.spawn,
      profile: input.profile,
    });
    // Help is local. Never read the user's conversations to check compatibility.
    const outdated = probe.authenticated && await (input.spawn ?? spawnDwsProcess)({
        command: [input.command?.trim() || input.env.REGENIC_DWS_CLI?.trim() || "dws",
          "chat", "+recent-conversations", "--help"],
        env: input.env,
        timeout_ms: 3000,
      }).then(missingRecentCommand, () => false);
    result = { at: now, ...probe, outdated };
    cache.set(key, result);
  }
  return {
    services: {
      dws: result.outdated ? {
        ready: false,
        phase: "outdated",
        hint: "probe.outdated",
      } : {
        ready: result.installed && result.authenticated,
        phase: !result.installed ? "missing" : result.authenticated ? "ready" : "signed_out",
        hint: !result.installed
          ? "probe.notInstalled"
          : !result.authenticated
            ? "probe.notSignedIn"
            : "probe.ready",
      },
    },
  };
}

export function resetDingTalkProbeForTests(): void {
  cache.clear();
}

function probeCacheKey(input: {
  env: NodeJS.ProcessEnv;
  command?: string;
  profile?: string;
  spawn?: DwsRunOptions["spawn"];
}): string {
  const env = Object.entries(input.env).sort(([left], [right]) =>
    left.localeCompare(right),
  );
  const envHash = createHash("sha256").update(JSON.stringify(env)).digest("hex");
  let spawnId = 0;
  if (input.spawn) {
    spawnId = spawnIds.get(input.spawn) ?? nextSpawnId++;
    spawnIds.set(input.spawn, spawnId);
  }
  const command = input.command?.trim() || input.env.REGENIC_DWS_CLI?.trim() || "dws";
  return JSON.stringify([command, envHash, spawnId, input.profile]);
}
