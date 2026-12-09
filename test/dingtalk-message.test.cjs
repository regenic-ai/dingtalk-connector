const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const { messageFromCli, timeToMillis } = require("../dist/dingtalk-client");
const {
  dingtalkChannelMessageId,
  dingtalkMentionLabels,
  dingtalkMentionNameIndex,
  dingtalkMentionPlan,
  dingtalkRecordExternalId,
  dingtalkSelfIds,
  isDingTalkSelfSender,
} = require("../dist/dingtalk-message");

describe("dws message parsing", () => {
  it("reads a group history row", () => {
    const message = messageFromCli({
      messageId: "msg-1",
      conversationId: "cid-group",
      conversationType: "group",
      conversationTitle: "工程群",
      senderId: "staff-1",
      sender: "小钉",
      senderType: "user",
      messageType: "text",
      text: " 你好 ",
      createTime: "2026-08-01T00:00:00.000Z",
    }, "cid-group");
    assert.equal(message.conversation_id, "cid-group");
    assert.equal(message.chat_mode, "group");
    assert.equal(message.text, "你好");
    assert.equal(message.sender_id, "staff-1");
    assert.equal(message.sender_label, "小钉");
    assert.equal(message.create_at, Date.parse("2026-08-01T00:00:00.000Z"));
  });

  it("reads a direct chat and keeps the peer", () => {
    const message = messageFromCli({
      openMessageId: "msg-2",
      conversationType: "1",
      sender: { id: "staff-2", name: "阿花" },
      messageType: "text",
      text: { content: "在吗" },
      createTime: 1_700_000_000_000,
    }, "cid-direct");
    assert.equal(message.msg_id, "msg-2");
    assert.equal(message.chat_mode, "p2p");
    assert.equal(message.peer_user_id, "staff-2");
    assert.equal(message.text, "在吗");
    assert.equal(timeToMillis("1700000000000"), 1_700_000_000_000);
  });

  it("keeps media rows as a placeholder with their resource refs", () => {
    const image = messageFromCli({
      messageId: "msg-3",
      senderId: "staff-1",
      messageType: "picture",
      createTime: 10,
    }, "cid-group");
    assert.equal(image.text, "[image]");
    const file = messageFromCli({
      messageId: "msg-4",
      senderId: "staff-1",
      messageType: "file",
      threadId: "thread-1",
      resourceRefs: [{ type: "fileId", resourceId: "file-1", fileName: "周报.pdf" }],
      createTime: 10,
    }, "cid-group");
    assert.equal(file.text, "[file] 周报.pdf");
    assert.equal(file.thread_id, "thread-1");
    assert.deepEqual(file.resources, [{ resource_id: "file-1", type: "fileId", name: "周报.pdf" }]);
  });

  it("addresses a group or direct message by conversation and keeps the raw dws id", () => {
    assert.equal(dingtalkRecordExternalId("cid-group", "msg-1"), "cid-group:msg-1");
    assert.equal(dingtalkRecordExternalId("cid-direct", "msg-2"), "cid-direct:msg-2");
    assert.equal(dingtalkChannelMessageId("cid-group", "cid-group:msg-1"), "msg-1");
    assert.equal(dingtalkChannelMessageId("cid-direct", "cid-direct:out:msg-2"), undefined);
    assert.equal(dingtalkChannelMessageId("cid-group", "cid-group:out:local"), undefined);
    assert.equal(dingtalkChannelMessageId("cid-group", "msg-1"), "msg-1");
    assert.equal(dingtalkChannelMessageId("cid-group", undefined), undefined);
  });

  it("treats both staff id and openDingTalkId as the logged-in sender", () => {
    const ids = dingtalkSelfIds({
      result: [{
        orgEmployeeModel: {
          userId: "07306948924838",
          openDingTalkId: "DiPnZMqsciSWC0XmZlKch9ESwiEiE",
        },
      }],
    });
    assert.deepEqual(ids.sort(), ["07306948924838", "DiPnZMqsciSWC0XmZlKch9ESwiEiE"].sort());
    assert.equal(isDingTalkSelfSender("DiPnZMqsciSWC0XmZlKch9ESwiEiE", ids), true);
    assert.equal(isDingTalkSelfSender("someone-else", ids), false);
  });

  it("mentions one member, a parenthetical alias, and everyone", () => {
    const names = dingtalkMentionNameIndex([
      { id: "wan", name: "万雪旗" },
      ...dingtalkMentionLabels({ nick: "熊志健（Jay）" }).map((name) => ({ id: "jay", name })),
      { id: "me", name: "熊峰" },
    ]);
    const plan = dingtalkMentionPlan("请@万雪旗，以及 @Jay @所有人 user@host.com", names);
    assert.equal(plan.text, "请<@wan>，以及 <@jay> <@all> user@host.com");
    assert.deepEqual(plan.at_open_dingtalk_ids, ["wan", "jay"]);
    assert.equal(plan.at_all, true);
  });

  it("leaves a name shared by two members as plain text", () => {
    const names = dingtalkMentionNameIndex([
      { id: "a", name: "小钉" },
      { id: "b", name: "小钉" },
    ]);
    const plan = dingtalkMentionPlan("@小钉", names);
    assert.equal(plan.text, "@小钉");
    assert.deepEqual(plan.at_open_dingtalk_ids, []);
    assert.equal(plan.at_all, false);
  });

  it("keeps one image when dws repeats the picture placeholder and its media id", () => {
    const message = messageFromCli({
      messageId: "msg-img",
      senderId: "staff-1",
      text: "[图片消息](mediaId=$iwEcAqNqcGcDAQTRBJIF0QGGBrDYKNRFbhKppAroCpX4E4sAB)",
      resourceRefs: [
        { type: "mediaId", resourceId: "$iwEcAqNqcGcDAQTRBJIF0QGGBrDYKNRFbhKppAroCpX4E4sAB" },
        { type: "mediaId", resourceId: "@lQDPJw1hAUjTetnNAYbNBJKw2CjURW4SqaQK6AqV", contentType: "image" },
      ],
      createTime: 10,
    }, "cid-group");
    assert.equal(message.text, "");
    assert.deepEqual(message.resources, [
      { resource_id: "@lQDPJw1hAUjTetnNAYbNBJKw2CjURW4SqaQK6AqV", type: "mediaId" },
    ]);

    const caption = messageFromCli({
      messageId: "msg-caption",
      senderId: "staff-1",
      text: "看这张\n[图片](mediaId=$only)",
      resourceRefs: [{ type: "mediaId", resourceId: "$only" }],
      createTime: 10,
    }, "cid-group");
    assert.equal(caption.text, "看这张");
    assert.deepEqual(caption.resources, [{ resource_id: "$only", type: "mediaId" }]);
  });

  it("drops a row with neither text nor media", () => {
    assert.equal(messageFromCli({
      messageId: "msg-5",
      senderId: "staff-1",
      messageType: "system",
      createTime: 10,
    }, "cid-group"), undefined);
  });
});
