const assert = require("node:assert/strict");
const { afterEach, describe, it } = require("node:test");
const { createHost, definePlugin } = require("@regenic/plugin-host");
const {
  MemoryConnectorRegistry,
  MemoryEgressRegistry,
  verifyChannelDriverConformance,
} = require("@regenic/connector-test-utils");
const { ChannelDriverError } = require("@regenic/connector-contract");
const { DwsCliClient, probeDwsAuth } = require("../dist/dingtalk-client");
const { DingTalkCliError } = require("../dist/dingtalk-cli");
const {
  DingTalkChatEgress,
  dingtalkChatDriver,
  dingtalkChatPlugin,
  resetDwsClientsForTests,
} = require("../dist/index.js");

describe("dingtalkChatPlugin", () => {
  it("registers one stream and one egress adapter per conversation", async () => {
    const host = await createHost();
    const connectors = new MemoryConnectorRegistry();
    const egress = new MemoryEgressRegistry();
    await host.plugin(definePlugin({
      name: "registries",
      apply(ctx) {
        ctx.provide("connectors", connectors);
        ctx.provide("egress", egress);
      },
    }));
    const mounted = await host.plugin(dingtalkChatPlugin, {
      installation_id: "ding-1",
      org_id: "local-owner",
      client: idleClient(),
      conversations: [
        { conversation_id: "cid-1", name: "工程群", chat_mode: "group" },
        { conversation_id: "cid-2", name: "小钉", chat_mode: "p2p", peer_user_id: "staff-2" },
      ],
    });
    assert.deepEqual(
      connectors.listStreams("ding-1").map((stream) => stream.thread_id),
      ["dingtalk:cid-1", "dingtalk:cid-2"],
    );
    assert.equal(egress.get("ding-1", "chat:cid-2")?.source, "dingtalk");
    await mounted.dispose();
    assert.equal(connectors.listStreams("ding-1").length, 0);
    await host.dispose();
  });
});

describe("DingTalkChatEgress", () => {
  it("sends text, an inline image, and a file", async () => {
    const calls = [];
    const egress = new DingTalkChatEgress({
      ...idleClient(),
      async sendText(input) {
        calls.push(input);
        return { message_id: `sent-${calls.length}`, channel_message_id: `msg-${calls.length}` };
      },
    }, {
      installation_id: "ding-1",
      conversation_id: "cid-1",
      chat_mode: "group",
    });
    const receipt = await egress.send({
      installation_id: "ding-1",
      idempotency_key: "k-1",
      content: [
        { role: "body", media_type: "text/plain", text: "看图" },
        {
          role: "attachment",
          media_type: "image/png",
          source_filename: "photo.png",
          bytes: Uint8Array.from([1, 2, 3]),
        },
        {
          role: "attachment",
          media_type: "application/pdf",
          source_filename: "周报.pdf",
          bytes: Uint8Array.from([4]),
        },
      ],
    });
    assert.equal(calls.length, 2);
    assert.equal(calls[0].markdown, "看图\n\n![0-photo.png](./0-photo.png)");
    assert.equal(calls[0].local_files[0].filename, "0-photo.png");
    assert.equal(calls[0].idempotency_key, "k-1");
    assert.equal(calls[0].text, undefined);
    assert.equal(calls[1].file.filename, "1-周报.pdf");
    assert.equal(calls[1].idempotency_key, "k-1:file:0");
    assert.equal(receipt.rpc_id, "sent-1");
    assert.deepEqual(receipt.channel_message_ids, ["msg-1", "msg-2"]);
    await assert.rejects(
      () => egress.send({
        installation_id: "ding-1",
        content: [{
          role: "attachment",
          media_type: "image/png",
          bytes: new Uint8Array(),
        }],
      }),
      (error) => error instanceof DingTalkCliError,
    );
    assert.equal(calls.length, 2);
  });

  it("keeps a real image suffix and stays within one path component", async () => {
    const calls = [];
    const egress = new DingTalkChatEgress({
      ...idleClient(),
      async sendText(input) {
        calls.push(input);
        return { message_id: "sent-1", channel_message_id: "msg-1" };
      },
    }, {
      installation_id: "ding-1",
      conversation_id: "cid-1",
      chat_mode: "group",
    });
    await egress.send({
      installation_id: "ding-1",
      content: [{
        role: "attachment",
        media_type: "image/png",
        source_filename: "Screenshot 2026-12-09 at 2.28.00 PM.png",
        bytes: Uint8Array.from([1]),
      }],
    });
    const shot = "0-Screenshot-2026-12-09-at-2.28.00-PM.png";
    assert.equal(calls[0].local_files[0].filename, shot);
    assert.equal(calls[0].markdown, `![${shot}](./${shot})`);

    const long = `${"甲".repeat(200)}.png`;
    await egress.send({
      installation_id: "ding-1",
      content: [{
        role: "attachment",
        media_type: "image/png",
        source_filename: long,
        bytes: Uint8Array.from([1]),
      }],
    });
    const stored = calls[1].local_files[0].filename;
    assert.equal(stored.endsWith(".png"), true);
    assert.equal(Buffer.byteLength(stored) <= 255, true);
    assert.equal(stored.includes(" "), false);
    assert.equal(calls[1].markdown, `![${stored}](./${stored})`);

    await egress.send({
      installation_id: "ding-1",
      content: [{
        role: "attachment",
        media_type: "image/png",
        source_filename: "design.v2",
        bytes: Uint8Array.from([1]),
      }],
    });
    assert.equal(calls[2].local_files[0].filename, "0-design.v2.png");
    assert.equal(calls[2].markdown, "![0-design.v2.png](./0-design.v2.png)");

    await egress.send({
      installation_id: "ding-1",
      content: [{
        role: "attachment",
        media_type: "image/png",
        source_filename: "Screenshot 2026-12-09 at 2.28.00",
        bytes: Uint8Array.from([1]),
      }],
    });
    const unsuffixed = "0-Screenshot-2026-12-09-at-2.28.00.png";
    assert.equal(calls[3].local_files[0].filename, unsuffixed);
    assert.equal(calls[3].markdown, `![${unsuffixed}](./${unsuffixed})`);

    await egress.send({
      installation_id: "ding-1",
      content: [{
        role: "attachment",
        media_type: "image/jpeg",
        source_filename: "photo.jpeg",
        bytes: Uint8Array.from([1]),
      }],
    });
    assert.equal(calls[4].local_files[0].filename, "0-photo.jpeg");
  });

  it("sends the later file after an earlier file fails", async () => {
    const calls = [];
    let failNext = false;
    const egress = new DingTalkChatEgress({
      ...idleClient(),
      async sendText(input) {
        if (failNext || input.file?.filename.endsWith("b.pdf")) {
          throw new Error("network");
        }
        calls.push(input);
        return { message_id: `sent-${calls.length}`, channel_message_id: `msg-${calls.length}` };
      },
    }, {
      installation_id: "ding-1",
      conversation_id: "cid-1",
      chat_mode: "group",
    });
    const receipt = await egress.send({
      installation_id: "ding-1",
      idempotency_key: "k-1",
      content: [
        { role: "body", media_type: "text/plain", text: "两份" },
        { role: "attachment", media_type: "application/pdf", source_filename: "a.pdf", bytes: Uint8Array.from([1]) },
        { role: "attachment", media_type: "application/pdf", source_filename: "b.pdf", bytes: Uint8Array.from([2]) },
        { role: "attachment", media_type: "application/pdf", source_filename: "c.pdf", bytes: Uint8Array.from([3]) },
      ],
    });
    assert.deepEqual(calls.map((call) => call.file?.filename ?? call.text), ["两份", "0-a.pdf", "2-c.pdf"]);
    assert.equal(receipt.rpc_id, "sent-1");
    assert.deepEqual(receipt.channel_message_ids, ["msg-1", "msg-2", "msg-3"]);
    failNext = true;
    await assert.rejects(
      () => egress.send({
        installation_id: "ding-1",
        content: [{ role: "body", media_type: "text/plain", text: "失败" }],
      }),
      /network/,
    );
  });

  it("turns a unique group nickname into a DingTalk mention", async () => {
    const calls = [];
    const listed = [];
    const egress = new DingTalkChatEgress({
      ...idleClient(),
      async listChatMembers(conversationId) {
        listed.push(conversationId);
        return {
          complete: true,
          items: [{ id: "wan", name: "万雪旗" }, { id: "jay", name: "Jay" }],
        };
      },
      async sendText(input) {
        calls.push(input);
        return { message_id: "sent-2" };
      },
    }, {
      installation_id: "ding-1",
      conversation_id: "cid-1",
      chat_mode: "group",
    });
    await egress.send({
      installation_id: "ding-1",
      content: [{ role: "body", media_type: "text/plain", text: "@万雪旗 @所有人" }],
    });
    assert.deepEqual(listed, ["cid-1"]);
    assert.equal(calls[0].text, "<@wan> <@all>");
    assert.deepEqual(calls[0].at_open_dingtalk_ids, ["wan"]);
    assert.equal(calls[0].at_all, true);
  });

  it("does not guess a mention when the member list is incomplete", async () => {
    const calls = [];
    const egress = new DingTalkChatEgress({
      ...idleClient(),
      async listChatMembers() {
        return { complete: false, items: [{ id: "wan", name: "万雪旗" }] };
      },
      async sendText(input) {
        calls.push(input);
        return { message_id: "sent-3" };
      },
    }, {
      installation_id: "ding-1",
      conversation_id: "cid-1",
      chat_mode: "group",
    });
    await egress.send({
      installation_id: "ding-1",
      content: [{ role: "body", media_type: "text/plain", text: "@万雪旗" }],
    });
    assert.equal(calls[0].text, "@万雪旗");
    assert.equal(calls[0].at_open_dingtalk_ids, undefined);
  });

  it("does not mention anyone in a direct chat", async () => {
    const calls = [];
    let listed = false;
    const egress = new DingTalkChatEgress({
      ...idleClient(),
      async listChatMembers() {
        listed = true;
        return { complete: true, items: [{ id: "jay", name: "Jay" }] };
      },
      async sendText(input) {
        calls.push(input);
        return { message_id: "sent-4" };
      },
    }, {
      installation_id: "ding-1",
      conversation_id: "cid-2",
      chat_mode: "p2p",
    });
    await egress.send({
      installation_id: "ding-1",
      content: [{ role: "body", media_type: "text/plain", text: "@Jay" }],
    });
    assert.equal(listed, false);
    assert.equal(calls[0].text, "@Jay");
  });
});

describe("dingtalkChatDriver", () => {
  afterEach(() => {
    resetDwsClientsForTests();
  });

  it("installs from a dws login without storing an app secret", () => {
    const installed = dingtalkChatDriver.install({
      id: "ding-1",
      org_id: "local-owner",
      config: { selection: "recent", kinds: ["group"] },
      now: "2026-10-14T00:00:00.000Z",
    });
    assert.equal(installed.config.client_secret, undefined);
    assert.equal(installed.config.selection, "recent");
    assert.equal(installed.credentials_ref, "keychain:dingtalk-chat");
    verifyChannelDriverConformance({
      driver: dingtalkChatDriver,
      enabled: installed,
      disabled: { ...installed, status: "disabled" },
    });
    assert.equal(dingtalkChatDriver.capabilities(installed).attention, true);
    assert.equal(dingtalkChatDriver.capabilities(installed).sync, true);
    assert.equal(dingtalkChatDriver.capabilities(installed).reply, true);
  });

  it("requires a conversation when the install picks conversations", () => {
    assert.throws(
      () => dingtalkChatDriver.install({
        id: "ding-1",
        org_id: "local-owner",
        config: { selection: "pick" },
        now: "2026-10-14T00:00:00.000Z",
      }),
      (error) => error instanceof ChannelDriverError && error.code === "invalid_config",
    );
  });

  it("mounts recently active conversations from dws", async () => {
    const { setDwsRunOptionsForTests } = require("../dist/dingtalk-client");
    setDwsRunOptionsForTests({
      spawn: async (input) => {
        const command = input.command.join(" ");
        if (command.includes("+recent-conversations")) {
          return json({
            conversations: [
              { openConversationId: "cid-1", title: "工程群", conversationType: "group" },
            ],
          });
        }
        return json({});
      },
    });
    const { host, connectors, facade } = await mountedHost();
    const installed = dingtalkChatDriver.install({
      id: "ding-1",
      org_id: "local-owner",
      config: { selection: "recent" },
      now: "2026-10-14T00:00:00.000Z",
    });
    const streams = await dingtalkChatDriver.resolveStreams(
      installed,
      facade,
      {},
      { discover: true },
    );
    assert.deepEqual(streams.map((stream) => stream.thread_id), ["dingtalk:cid-1"]);
    assert.equal(connectors.getStream("ding-1", "chat:cid-1")?.label, "工程群");
    await host.dispose();
  });

  it("pushes new messages through the host and remounts saved conversations", async () => {
    const { host, connectors, facade } = await mountedHost();
    const installed = {
      ...dingtalkChatDriver.install({
        id: "ding-1",
        org_id: "local-owner",
        config: { selection: "recent" },
        now: "2026-10-14T00:00:00.000Z",
      }),
      updated_at: "2026-10-14T00:00:00.000Z",
    };
    const started = [];
    const stopped = [];
    const pushes = [];
    facade.livePush = {
      start(input) {
        started.push(input);
      },
      stop(id) {
        stopped.push(id);
      },
      async nudge() {
        return false;
      },
      has() {
        return started.length > 0;
      },
      generation() {
        return installed.updated_at;
      },
    };
    facade.push = async (_installation, batch) => {
      pushes.push(batch);
      return { accepted: 0, duplicate: 0, watermark: batch.watermark };
    };
    facade.ackedWatermark = async () => "saved-cursor";
    await dingtalkChatDriver.mountCatalogStreams(installed, facade, {}, [
      {
        stream_key: "chat:cid-9",
        thread_id: "dingtalk:cid-9",
        label: "已保存",
        kind: "group",
      },
    ]);
    assert.equal(connectors.getStream("ding-1", "chat:cid-9")?.label, "已保存");
    await dingtalkChatDriver.startInstallation(installed, facade);
    assert.equal(started.length, 1);
    assert.equal(started[0].installationId, "ding-1");
    assert.equal(started[0].generation, installed.updated_at);
    assert.deepEqual(
      started[0].listStreams().map((stream) => stream.stream_key),
      ["chat:cid-9"],
    );
    assert.equal(await started[0].resumeCursor("chat:cid-9"), "saved-cursor");
    await started[0].push({
      stream_key: "chat:cid-9",
      events: [],
      watermark: "cursor-1",
    });
    assert.equal(pushes[0].watermark, "cursor-1");
    await dingtalkChatDriver.stopInstallation(installed, facade, {
      reason: "shutdown",
      signal: new AbortController().signal,
    });
    assert.deepEqual(stopped, ["ding-1"]);
    await host.dispose();
  });
});

describe("DwsCliClient", () => {
  it("only reports a missing CLI as not installed and propagates other auth errors", async () => {
    await assert.rejects(
      () => probeDwsAuth({
        spawn: async () => {
          throw new Error("authentication service unavailable");
        },
      }),
      /authentication service unavailable/,
    );

    const missing = Object.assign(new Error("dws not found"), { code: "ENOENT" });
    assert.deepEqual(
      await probeDwsAuth({
        spawn: async () => {
          throw missing;
        },
      }),
      { installed: false, authenticated: false },
    );
  });

  it("uses the dws v1 flags for history, send and mark-read", async () => {
    const commands = [];
    const client = new DwsCliClient({
      spawn: async (input) => {
        commands.push(input.command);
        const joined = input.command.join(" ");
        if (joined.includes("+chat-messages")) {
          return json({
            contractVersion: "im.message-list.v1",
            messages: [{
              messageId: "m1",
              conversationId: "cid-1",
              senderId: "staff-1",
              sender: "小钉",
              messageType: "text",
              text: "历史",
              createTime: "2026-08-01T00:00:00.000Z",
            }],
            hasMore: true,
            nextPage: { time: "2026-08-01T00:00:00Z" },
          });
        }
        if (joined.includes("+messages-send")) {
          return json({ result: { openTaskId: "task-1", openMessageId: "msg-1" } });
        }
        return json({ success: true });
      },
    });
    const page = await client.listMessages({
      conversation_id: "cid-1",
      direction: "older",
      time: "2026-08-02T00:00:00Z",
    });
    assert.equal(page.items[0].text, "历史");
    assert.equal(page.has_more, true);
    assert.equal(page.next_time, "2026-08-01T00:00:00Z");
    assert.deepEqual(commands[0], [
      "dws", "chat", "+chat-messages", "--group", "cid-1", "--no-reactions",
      "--direction", "older", "--limit", "50", "--time", "2026-08-02T00:00:00Z",
      "--format", "json",
    ]);

    const sent = await client.sendText({ conversation_id: "cid-1", text: "回复", idempotency_key: "k-1" });
    assert.equal(sent.message_id, "msg-1");
    assert.equal(sent.channel_message_id, "msg-1");
    assert.deepEqual(commands[1], [
      "dws", "chat", "+messages-send", "--as", "user", "--group", "cid-1",
      "--text", "回复", "--idempotency-key", "k-1", "--ai-tag=false", "--yes", "--format", "json",
    ]);

    await client.sendText({
      conversation_id: "cid-1",
      text: "<@wan> <@all>",
      at_open_dingtalk_ids: ["wan"],
      at_all: true,
      idempotency_key: "k-2",
    });
    assert.deepEqual(commands[2], [
      "dws", "chat", "+messages-send", "--as", "user", "--group", "cid-1",
      "--text", "<@wan> <@all>", "--at-open-dingtalk-ids", "wan", "--at-all",
      "--idempotency-key", "k-2", "--ai-tag=false", "--yes", "--format", "json",
    ]);

    await client.sendText({ conversation_id: "cid-2", chat_mode: "p2p", peer_user_id: "staff-9", text: "单聊" });
    assert.deepEqual(commands[3].slice(5, 7), ["--user", "staff-9"]);

    await client.markRead({ conversation_id: "cid-1", message_id: "m1" });
    assert.deepEqual(commands[4], [
      "dws", "chat", "+conversation-mark-read", "--conversation-id", "cid-1",
      "--message-id", "m1", "--yes", "--format", "json",
    ]);
  });

  it("retries get-self after a failure instead of caching an empty identity", async () => {
    let calls = 0;
    const client = new DwsCliClient({
      spawn: async () => {
        calls += 1;
        if (calls === 1) {
          throw new Error("temporary");
        }
        return json({
          result: [{ orgEmployeeModel: { userId: "0730", openDingTalkId: "open-self" } }],
        });
      },
    });
    assert.deepEqual(await client.selfIdentityIds(), []);
    assert.deepEqual(await client.selfIdentityIds(), ["0730", "open-self"]);
    assert.equal(calls, 2);
    await client.selfIdentityIds();
    assert.equal(calls, 2);
  });

  it("writes an image and a file into the dws working directory", async () => {
    const { readFile } = require("node:fs/promises");
    const { join } = require("node:path");
    const commands = [];
    const client = new DwsCliClient({
      spawn: async (input) => {
        commands.push(input.command);
        const joined = input.command.join(" ");
        if (joined.includes("--markdown")) {
          const markdown = input.command[input.command.indexOf("--markdown") + 1];
          assert.equal(markdown, "看图\n\n![0-photo.png](./0-photo.png)");
          assert.equal((await readFile(join(input.cwd, "0-photo.png"))).length, 3);
        }
        if (joined.includes("--file")) {
          assert.equal(input.command[input.command.indexOf("--msg-type") + 1], "file");
          assert.equal(input.command[input.command.indexOf("--file") + 1], "./0-notes.txt");
          assert.equal((await readFile(join(input.cwd, "0-notes.txt"))).length, 1);
        }
        return json({
          result: { openMessageId: joined.includes("--file") ? "msg-file" : "msg-img" },
        });
      },
    });
    const image = await client.sendText({
      conversation_id: "cid-1",
      markdown: "看图\n\n![0-photo.png](./0-photo.png)",
      local_files: [{ filename: "0-photo.png", bytes: Uint8Array.from([1, 2, 3]) }],
      idempotency_key: "k-img",
    });
    const file = await client.sendText({
      conversation_id: "cid-1",
      file: { filename: "0-notes.txt", bytes: Uint8Array.from([4]) },
      idempotency_key: "k-file",
    });
    assert.equal(image.channel_message_id, "msg-img");
    assert.equal(file.channel_message_id, "msg-file");
    assert.equal(commands[0].includes("--text"), false);
    assert.equal(commands[0].includes("--ai-tag=false"), true);
    assert.equal(commands[1].includes("--markdown"), false);
  });

  it("joins a send task to the history message id", async () => {
    const commands = [];
    const client = new DwsCliClient({
      spawn: async (input) => {
        commands.push(input.command);
        const joined = input.command.join(" ");
        if (joined.includes("+messages-query-send-status")) {
          return json({
            actions: [{ result: { sendStatus: "SUCCESS", openMessageId: "msg-real" } }],
          });
        }
        return json({
          actions: [{ result: { openTaskId: "task-real" } }],
        });
      },
    });
    const sent = await client.sendText({
      conversation_id: "cid-1",
      text: "@Jay 111",
      idempotency_key: "k-1",
    });
    assert.equal(sent.message_id, "msg-real");
    assert.equal(sent.channel_message_id, "msg-real");
    assert.equal(commands[1][2], "+messages-query-send-status");
    assert.equal(commands[1][commands[1].indexOf("--open-task-id") + 1], "task-real");
  });

  it("reads a direct chat by the peer userId", async () => {
    const commands = [];
    const client = new DwsCliClient({
      spawn: async (input) => {
        commands.push(input.command);
        return json({ messages: [], hasMore: false });
      },
    });
    await client.listMessages({
      conversation_id: "cid-p2p",
      chat_mode: "p2p",
      peer_user_id: "staff-2",
      direction: "newer",
      time: "2026-08-01T00:00:00Z",
    });
    assert.deepEqual(commands[0].slice(3, 5), ["--user", "staff-2"]);
  });

  it("kills dws when the host aborts", async () => {
    const controller = new AbortController();
    const client = new DwsCliClient({
      spawn: (input) => new Promise((_resolve, reject) => {
        input.signal.addEventListener("abort", () => reject(new Error("aborted")));
      }),
    });
    const pending = client.listMessages({
      conversation_id: "cid-1",
      direction: "older",
      signal: controller.signal,
    });
    controller.abort();
    await assert.rejects(pending, /aborted/);
  });
});

function json(body) {
  return { stdout: JSON.stringify(body), stderr: "", exit_code: 0 };
}

async function mountedHost() {
  const host = await createHost();
  const connectors = new MemoryConnectorRegistry();
  const egress = new MemoryEgressRegistry();
  await host.plugin(definePlugin({
    name: "registries",
    apply(ctx) {
      ctx.provide("connectors", connectors);
      ctx.provide("egress", egress);
    },
  }));
  return {
    host,
    connectors,
    facade: {
      get: (name) => host.get(name),
      plugin: (plugin, config) => host.plugin(plugin, config),
      now: () => "2026-10-14T00:00:00.000Z",
      secrets: {
        async read() {
          return undefined;
        },
        write() {},
      },
    },
  };
}

function idleClient() {
  return {
    async listMessages() {
      return { items: [], has_more: false };
    },
    async listRecentConversations() {
      return [];
    },
    async listAllConversations() {
      return [];
    },
    describeConversation() {
      return undefined;
    },
    async sendText() {
      return { message_id: "sent-1" };
    },
    async selfUserId() {
      return "me";
    },
    async listUnread() {
      return [];
    },
    async markRead() {},
  };
}
