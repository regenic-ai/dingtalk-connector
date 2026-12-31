const assert = require("node:assert/strict");
const { test } = require("node:test");
const { EventEmitter } = require("node:events");
const { PassThrough } = require("node:stream");
const { createHost, definePlugin } = require("@regenic/plugin-host");
const { MemoryConnectorRegistry, MemoryEgressRegistry } = require("@regenic/connector-test-utils");
const { dingtalkChatDriver: driver } = require("../dist/dingtalk-chat-driver");

test("verified bindings survive reload, namespace history and never change sender on retry", async t => {
  const sends = [];
  let changed = false;
  t.mock.method(require("node:child_process"), "spawn", (_command, args) => {
    assert.ok(args.includes("--profile"));
    const profile = args[args.indexOf("--profile") + 1];
    assert.ok(["corp:a", "corp:b"].includes(profile));
    assert.ok(!JSON.stringify(args).includes("~profile~"), "provider must receive native IDs");
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() });
    const user = changed ? "replacement" : profile.at(-1);
    const result = response(args, profile, user, sends);
    queueMicrotask(() => {
      child.stdout.end(JSON.stringify(result));
      child.stderr.end();
      child.emit("close", 0);
    });
    return child;
  });
  const host = await createHost();
  t.after(() => host.dispose());
  await host.plugin(definePlugin({ name: "test", apply(ctx) {
    ctx.provide("connectors", new MemoryConnectorRegistry());
    ctx.provide("egress", new MemoryEgressRegistry());
  }}));
  const input = { now: new Date().toISOString(), org_id: "org", config: { selection: "recent", kinds: ["group"] } };
  const legacy = await driver.install({ ...input, id: "legacy" });
  const oldThread = { source: "dingtalk", target: "oc_same" };
  assert.ok(driver.matchesThread(legacy, oldThread));
  const rows = await Promise.all(["corp:a", "corp:b"].map(async (profile, index) => {
    const draft = await driver.install({ ...input, id: "i" + index, config: { ...input.config, profile } });
    return JSON.parse(JSON.stringify(draft));
  }));
  assert.equal(driver.accountBinding(legacy), null);
  assert.equal(driver.accountBinding(rows[0]), rows[0].credentials_ref);
  assert.notEqual(rows[0].credentials_ref, rows[1].credentials_ref);
  const results = await Promise.all(rows.map(async row => {
    const picker = await driver.listCatalogFieldOptionsPage({
      field: "conversation_ids", env: {}, values: { profile: row.config.profile }, limit: 10,
    });
    assert.equal(picker.options[0].value, "oc_same");
    assert.equal((await driver.observeConnection(row)).authorization, "authenticated");
    assert.equal(driver.matchesThread(row, oldThread), false);
    const source = await driver.bindSyncSource(row, host, {});
    const page = await source.listDirectory(null);
    assert.equal(page.members.length, 1);
    const member = page.members[0];
    const other = rows.find(other => row.id !== other.id);
    const foreign = { ...member, thread_id: member.thread_id.replace("~" + row.id + "~", "~" + other.id + "~") };
    await driver.mountCatalogStreams(row, host, {}, [foreign]);
    assert.equal(host.get("connectors").listStreams(row.id).length, 0);
    await driver.mountCatalogStreams(row, host, {}, [member]);
    const stream = host.get("connectors").getStream(row.id, member.stream_key);
    assert.equal(stream.thread_id, member.thread_id);
    const thread = { source: "dingtalk", target: stream.thread_id.slice("dingtalk:".length) };
    assert.ok(driver.ownsThread(row, thread));
    assert.equal(driver.matchesThread(legacy, thread), false);
    assert.equal(driver.matchesThread(rows.find(other => row.id !== other.id), thread), false);
    const { batch } = await stream.connector.poll(null, { media: false });
    const record = batch.records[0];
    assert.equal(record.scope.id, thread.target);
    assert.equal(require("@regenic/connector-contract").conversationId(record.source, record.external_id), member.thread_id);
    assert.equal(driver.outboundId(thread, { rpc_id: "om_sent" }), thread.target + ":out:om_sent");
    assert.equal(record.external_id, thread.target + ":om_same");
    const egress = await driver.bindEgress(row, thread, host, {});
    const intent = { installation_id: row.id, content: [{ role: "body", media_type: "text/plain", text: "hello" }] };
    await assert.rejects(egress.send({ ...intent, target: { scope_id: "oc_same" } }), /bound conversation/);
    await assert.rejects(egress.send({ ...intent, target: { scope_id: thread.target.replace(row.id, other.id) } }), /bound conversation/);
    await egress.send({ ...intent, target: { scope_id: thread.target } });
    return { record, thread, egress, intent };
  }));
  assert.deepEqual(sends.sort(), ["corp:a", "corp:b"]);
  assert.notEqual(results[0].record.external_id, results[1].record.external_id);
  assert.notEqual(results[0].record.actor.id, results[1].record.actor.id);
  await assert.rejects(driver.bindEgress(rows[1], results[0].thread, host, {}));
  await assert.rejects(driver.bindEgress(legacy, results[0].thread, host, {}));
  await assert.rejects(driver.bindEgress(rows[0], oldThread, host, {}));
  changed = true;
  assert.equal((await driver.observeConnection(rows[0])).authorization, "unknown");
  await assert.rejects(results[0].egress.send(results[0].intent));
  assert.equal(sends.length, 2);
});

function response(args, profile, user, sends) {
  if (args.includes("auth")) return { authenticated: true, corp_id: "corp", user_id: user };
  if (args.includes("+messages-send")) {
    sends.push(profile);
    assert.equal(args[args.indexOf("--group") + 1], "oc_same");
    return { messageId: "om_sent" };
  }
  if (args.includes("+chat-messages")) return { messages: [{
    messageId: "om_same", senderId: "ou_same", createTime: 1723420800000, text: "hi",
  }] };
  return { conversations: [{ openConversationId: "oc_same", title: "project", conversationType: "group" }] };
}
