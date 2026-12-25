const assert = require("node:assert/strict");
const { test } = require("node:test");
const { mkdtemp, mkdir, writeFile, rm } = require("node:fs/promises");
const { join, win32 } = require("node:path");
const { tmpdir } = require("node:os");
const { windowsDwsCommand, spawnDwsProcess, isDwsMissing } = require("../dist/dingtalk-cli");

test("resolves a Windows npm shim to the vendor executable without shell parsing", () => {
  const dir = "C:\\Users\\Test User\\npm";
  const shim = win32.join(dir, "dws.cmd");
  const vendor = win32.join(dir, "node_modules", "dingtalk-workspace-cli", "vendor", "dws.exe");
  const files = new Set([shim, vendor]);
  assert.deepEqual(windowsDwsCommand("dws", { Path: dir }, (p) => files.has(p)), { executable: vendor });
  assert.deepEqual(windowsDwsCommand("dws", { Path: "C:\\old", PATH: dir }, (p) => files.has(p)), { executable: vendor });
  assert.deepEqual(windowsDwsCommand(shim, {}, (p) => files.has(p)), { executable: vendor });
  const localShim = "C:\\work\\node_modules\\.bin\\dws.cmd";
  const localExe = "C:\\work\\node_modules\\dingtalk-workspace-cli\\vendor\\dws.exe";
  assert.deepEqual(windowsDwsCommand(localShim, {}, (p) => p === localShim || p === localExe), { executable: localExe });
});

test("supports explicit executable and JS paths and diagnoses broken npm installs", () => {
  const exe = "C:\\Program Files\\DWS\\dws.exe";
  const js = "C:\\Program Files\\DWS\\bin\\dws.js";
  const files = new Set([exe, js]);
  assert.deepEqual(windowsDwsCommand(exe, {}, (p) => files.has(p)), { executable: exe });
  assert.deepEqual(windowsDwsCommand(js, {}, (p) => files.has(p)), { executable: process.execPath, nodeScript: js });
  const shim = "C:\\npm\\dws.cmd";
  assert.throws(() => windowsDwsCommand(shim, {}, (p) => p === shim), (error) => {
    assert.match(error.message, /executable is missing/);
    assert.equal(isDwsMissing(error), false);
    return true;
  });
  assert.deepEqual(windowsDwsCommand("dws", { PATH: "C:\\empty" }, () => false), { executable: "dws" });
});

test("launches the npm JS entry on Windows and preserves arguments", { skip: process.platform !== "win32" }, async () => {
  const root = await mkdtemp(join(tmpdir(), "dws windows "));
  try {
    const npm = join(root, "npm");
    const bin = join(npm, "node_modules", "dingtalk-workspace-cli", "bin");
    await mkdir(bin, { recursive: true });
    await writeFile(join(npm, "dws.cmd"), "@echo off\r\nexit /b 9\r\n");
    await writeFile(join(bin, "dws.js"), "process.stdout.write(JSON.stringify(process.argv.slice(2)))");
    const result = await spawnDwsProcess({ command: ["dws", "a & b", "quote\\\"value"], env: { ...process.env, PATH: npm }, timeout_ms: 10000 });
    assert.equal(result.exit_code, 0);
    assert.deepEqual(JSON.parse(result.stdout), ["a & b", "quote\\\"value"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
