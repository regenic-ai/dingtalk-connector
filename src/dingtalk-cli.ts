import { bindingRef } from "./identity";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { win32 } from "node:path";

export class DingTalkCliError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DingTalkCliError";
  }
}

export interface DwsSpawnResult {
  stdout: string;
  stderr: string;
  exit_code: number;
}

export type DwsSpawn = (input: {
  command: string[];
  env?: NodeJS.ProcessEnv;
  timeout_ms: number;
  signal?: AbortSignal;
  cwd?: string;
}) => Promise<DwsSpawnResult>;

export interface DwsRunOptions {
  /** Exact corpId:userId. Never change the global DWS default. */
  profile?: string;
  expectedRef?: string;
  command?: string;
  env?: NodeJS.ProcessEnv;
  spawn?: DwsSpawn;
  timeout_ms?: number;
  signal?: AbortSignal;
  /** dws only writes downloads to relative paths inside its working directory. */
  cwd?: string;
}

const CLI_SLOTS = 4;
let activeSlots = 0;
const waiters: Array<() => void> = [];

const RECENT_COMMAND = /[+]recent-conversations/i;
const UNKNOWN_COMMAND = /unknown (?:command|subcommand)|unrecognized (?:command|subcommand)|no such command|invalid choice|unsupported command|未知命令/i;

export function missingRecentCommand(result: DwsSpawnResult): boolean {
  const output = result.stderr + "\n" + result.stdout;
  if (result.exit_code !== 0) {
    return RECENT_COMMAND.test(output) && UNKNOWN_COMMAND.test(output);
  }
  // DWS 1.0.50 prints parent `dws chat` help and exits 0 for an unknown leaf.
  return !RECENT_COMMAND.test(output) && /^Available Commands:/im.test(output)
    && /^\s*dws chat \[command\]/im.test(output);
}

export async function verifyDwsProfile(options: DwsRunOptions): Promise<string> {
  const profile = options.profile;
  if (!profile) throw new DingTalkCliError("Expected a named DWS profile");
  const result = await runDws(["auth", "status", "--readonly"], { ...options, expectedRef: undefined }) as {
    authenticated?: boolean; corp_id?: string; user_id?: string;
  };
  if (result?.authenticated !== true || !result.corp_id || !result.user_id ||
      profile !== result.corp_id + ":" + result.user_id ||
      (options.expectedRef && bindingRef(profile, profile) !== options.expectedRef)) {
    throw new DingTalkCliError("Cannot verify bound DWS profile");
  }
  return profile;
}

export async function runDws(
  args: string[],
  options: DwsRunOptions = {},
): Promise<unknown> {
  throwIfAborted(options.signal);
  const profile = options.profile;
  if (profile !== undefined && !/^[A-Za-z0-9_][A-Za-z0-9_.-]*:[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(profile)) {
    throw new DingTalkCliError("An exact DWS profile is required");
  }
  if (options.expectedRef) await verifyDwsProfile(options);
  await acquireSlot();
  try {
    throwIfAborted(options.signal);
    const executable = options.command?.trim() || options.env?.REGENIC_DWS_CLI?.trim() || "dws";
    const result = await (options.spawn ?? spawnDwsProcess)({
      command: [executable, ...args, "--format", "json", ...(profile ? ["--profile", profile] : [])],
      env: options.env,
      timeout_ms: options.timeout_ms ?? 30_000,
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.cwd ? { cwd: options.cwd } : {}),
    });
    if (args[0] === "chat" && args[1] === "+recent-conversations" && missingRecentCommand(result)) {
      throw Object.assign(new DingTalkCliError("Update DWS to support chat +recent-conversations"), {
        code: "helper_outdated",
      });
    }
    if (result.exit_code !== 0) {
      throw new DingTalkCliError(cliFailure(result));
    }
    return parseCliJson(result.stdout);
  } finally {
    releaseSlot();
  }
}

/** Resolve npm's Windows shim to its executable without invoking a shell. */
export function windowsDwsCommand(
  command: string,
  env: NodeJS.ProcessEnv,
  exists: (path: string) => boolean = existsSync,
): { executable: string; nodeScript?: string } {
  const pathValue = Object.entries(env).reverse().find(([key]) => key.toLowerCase() === "path")?.[1] ?? "";
  const hasDirectory = /[\\/]/.test(command) || /^[a-z]:/i.test(command);
  const extension = win32.extname(command).toLowerCase();
  const candidates = hasDirectory
    ? extension ? [command] : [command, command + ".exe", command + ".cmd"]
    : pathValue.split(";").filter(Boolean).flatMap((dir) => {
        const base = win32.join(dir.replace(/^"|"$/g, ""), command);
        return extension ? [base] : [base + ".exe", base + ".cmd"];
      });
  for (const candidate of candidates) {
    if (!exists(candidate)) continue;
    const ext = win32.extname(candidate).toLowerCase();
    if (ext === ".js" || ext === ".cjs") return { executable: process.execPath, nodeScript: candidate };
    if (ext !== ".cmd" && ext !== ".bat") return { executable: candidate };
    // npm puts its shim beside node_modules; avoid executing arbitrary batch files.
    if (win32.basename(candidate).toLowerCase() !== "dws.cmd") {
      throw new DingTalkCliError("Cannot start DWS batch file. Set REGENIC_DWS_CLI to dws.exe or bin/dws.js.");
    }
    const dir = win32.dirname(candidate);
    const roots = win32.basename(dir).toLowerCase() === ".bin"
      ? [win32.join(dir, "..", "dingtalk-workspace-cli")]
      : [win32.join(dir, "node_modules", "dingtalk-workspace-cli")];
    for (const root of roots) {
      const binary = win32.join(root, "vendor", "dws.exe");
      const script = win32.join(root, "bin", "dws.js");
      if (exists(binary)) return { executable: binary };
      if (exists(script)) return { executable: process.execPath, nodeScript: script };
    }
    throw new DingTalkCliError("DWS is installed, but its executable is missing. Reinstall dingtalk-workspace-cli and try again.");
  }
  // Preserve ENOENT for the existing installation probe.
  return { executable: command };
}

export function spawnDwsProcess(input: {
  command: string[];
  env?: NodeJS.ProcessEnv;
  timeout_ms: number;
  signal?: AbortSignal;
  cwd?: string;
}): Promise<DwsSpawnResult> {
  return new Promise((resolve, reject) => {
    const env = input.env ?? process.env;
    const requested = input.command[0] ?? "dws";
    const launch = process.platform === "win32" ? windowsDwsCommand(requested, env) : { executable: requested };
    const child = spawn(launch.executable, [...(launch.nodeScript ? [launch.nodeScript] : []), ...input.command.slice(1)], {
      env: launch.nodeScript ? { ...env, ELECTRON_RUN_AS_NODE: "1" } : env,
      ...(input.cwd ? { cwd: input.cwd } : {}),
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish(() => reject(new DingTalkCliError("dws timed out")));
    }, input.timeout_ms);
    const onAbort = () => {
      clearTimeout(timer);
      child.kill("SIGKILL");
      finish(() => reject(abortError(input.signal)));
    };
    input.signal?.addEventListener("abort", onAbort, { once: true });
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", (error: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      if (process.platform === "win32" && error.code === "ENOENT") {
        const hint = new Error("DWS could not be started on Windows. Install dingtalk-workspace-cli or set REGENIC_DWS_CLI to dws.exe or bin/dws.js.");
        Object.assign(hint, { code: error.code });
        finish(() => reject(hint));
      } else {
        finish(() => reject(error));
      }
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      finish(() => resolve({
        stdout,
        stderr,
        exit_code: code ?? 1,
      }));
    });

    function finish(done: () => void): void {
      if (settled) {
        return;
      }
      settled = true;
      input.signal?.removeEventListener("abort", onAbort);
      done();
    }
  });
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    throw abortError(signal);
  }
}

function abortError(signal: AbortSignal | undefined): Error {
  const reason: unknown = signal?.reason;
  if (reason instanceof Error) {
    return reason;
  }
  const error = new Error("dws aborted");
  error.name = "AbortError";
  return error;
}

export function isDwsMissing(error: unknown): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    (error as NodeJS.ErrnoException).code === "ENOENT"
  );
}

export function parseCliJson(stdout: string): unknown {
  const trimmed = stdout.trim();
  if (!trimmed) {
    return {};
  }
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    const start = trimmed.indexOf("{");
    const end = trimmed.lastIndexOf("}");
    if (start >= 0 && end > start) {
      return JSON.parse(trimmed.slice(start, end + 1)) as unknown;
    }
    throw new DingTalkCliError("dws returned non-JSON output");
  }
}

function cliFailure(result: DwsSpawnResult): string {
  const detail = result.stderr.trim() || result.stdout.trim();
  const line = detail.split("\n").find((entry) => entry.trim())?.trim();
  return line ? `dws failed (${result.exit_code}): ${line.slice(0, 240)}` : `dws failed (${result.exit_code})`;
}

async function acquireSlot(): Promise<void> {
  if (activeSlots < CLI_SLOTS) {
    activeSlots += 1;
    return;
  }
  await new Promise<void>((resolve) => {
    waiters.push(resolve);
  });
}

function releaseSlot(): void {
  const next = waiters.shift();
  if (next) {
    next();
    return;
  }
  activeSlots = Math.max(0, activeSlots - 1);
}
