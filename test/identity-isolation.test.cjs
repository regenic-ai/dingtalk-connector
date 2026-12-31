const { test } = require("node:test");
const assert = require("node:assert/strict");
const { dwsClientFor, DwsCliClient, releaseDwsClient } = require("../dist/dingtalk-client");
const { probeDingTalkCatalog } = require("../dist/probe");
const json = data => ({ stdout: JSON.stringify(data), stderr: "", exit_code: 0 });

test("routing clients are local to the org, installation, generation and profile", () => {
  const owner = { org_id: "org", id: "i" };
  const options = { profile: "corp:a" };
  const client = dwsClientFor(options, owner);
  assert.equal(dwsClientFor(options, owner), client);
  assert.notEqual(dwsClientFor(options), client);
  assert.notEqual(dwsClientFor(options, { ...owner, org_id: "other" }), client);
  assert.notEqual(dwsClientFor(options, { ...owner, id: "j" }), client);
  assert.notEqual(dwsClientFor({ profile: "corp:b" }, owner), client);
  const replacement = dwsClientFor(options, owner);
  assert.notEqual(dwsClientFor(options, { ...owner, updated_at: "new" }), replacement);
  const current = dwsClientFor(options, owner);
  releaseDwsClient(owner);
  assert.notEqual(dwsClientFor(options, owner), current);
});

test("profiles isolate probes and peer routing even with identical conversation IDs", async () => {
  const routes = [];
  const spawn = async ({ command }) => {
    if (command.includes("--help")) return json({});
    const profile = command.at(-1);
    assert.equal(command.at(-2), "--profile");
    if (command.includes("auth")) return json({ authenticated: profile === "corp:a" });
    if (command.includes("+conversation-list")) return json({ conversations: [
      { openConversationId: "shared-id", conversationType: "p2p", userId: "peer-" + profile },
    ] });
    routes.push([profile, command[command.indexOf("--user") + 1]]);
    return json({ messages: [], hasMore: false });
  };
  for (const profile of ["corp:a", "corp:b"]) {
    const result = await probeDingTalkCatalog({ profile, env: {}, spawn });
    assert.equal(result.services.dws.ready, profile === "corp:a");
  }
  await Promise.all(["corp:a", "corp:b"].map(async profile => {
    const client = new DwsCliClient({ profile, spawn });
    await client.listAllConversations();
    await client.listMessages({ conversation_id: "shared-id", direction: "newer" });
  }));
  assert.deepEqual(routes.sort(), [["corp:a", "peer-corp:a"], ["corp:b", "peer-corp:b"]]);
  await assert.rejects(new DwsCliClient({ profile: "corp", spawn }).listAllConversations(), /exact DWS profile/);
});
