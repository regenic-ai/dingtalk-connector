# 钉钉连接器

Regenic 的钉钉会话连接器。走 DingTalk Workspace CLI（`dws`），以当前登录用户读取群和单聊，和飞书连接器走 `lark-cli` 是同一类集成。

按 dws v1.0.64 的参数实现：

- 历史：`dws chat +chat-messages --group <cid>`。单聊若有对方 userId 则用 `--user`，没有时仍用会话 ID 的 `--group` 读取。用 `--time` 加 `--direction older|newer` 按时间边界翻页，每页 50 条。群和单聊都以 `会话ID:消息ID` 入库，同一个聊天合成一个会话；本机回复是 `会话ID:out:消息ID`，并进同一会话。升级前已经按裸消息 ID 入库的游标会改写一次：旧编号撤回，同一条消息改记到会话 ID 下。已读回执如果落在本机发送记录上，改去标历史里的最新一条，不用任务号。
- 会话：最近活跃用 `+recent-conversations`，全部用 `+conversation-list --page-all`。自选会话在这两份列表里都分不出群或单聊时，再查 `+conversation-info --group <id>`。
- 回复：`+messages-send --as user --ai-tag=false`，带 `--idempotency-key`，重试不会重复发送。关掉 AI 角标后，钉钉里显示为本人发送，而不是「通过 AI 发送」。纯文本用 `--text`。png、jpeg、gif、webp 和文字放在同一条 `--markdown` 里，图片写成 `![说明](./文件名)`，由 dws 上传。pdf、txt、md、csv、json、zip 以及其它非图片附件各发一条 `--msg-type file --file`。语音和视频字节也按普通文件发出，不发成语音条。群里的 `@名字` 在成员列表完整、且这个名字只对应一个人时，换成 `<@openDingTalkId>` 并带上 `--at-open-dingtalk-ids`；`@所有人` 带 `--at-all`。对不上的名字保持原文，不会猜一个人。发送结果如果只有 `openTaskId`，再用 `+messages-query-send-status` 取 `openMessageId`，这样同步回来的同一条会并到本机发出的那条上。单个附件上限 8 MB。
- 未读和已读：`+unread-chats`、`+conversation-mark-read --conversation-id --message-id`。

- 附件：收到的图片、文件、语音和视频先以占位文字加附件指针入库，再在媒体通道里用 `+messages-resource-download` 下载，以 `revise` 把文件补回原消息。单个文件上限 8 MB，失败按 1s、4s、16s… 退避重试 5 次。待下载队列存在 `~/.regenic/dingtalk-media-jobs`（可用 `REGENIC_DINGTALK_MEDIA_JOBS_DIR` 改位置），重启后继续。已发出的消息不能编辑，也不能撤回。

## 准备

组织管理员需要在开发者后台打开「CLI 访问管理」。

```bash
npm install -g dingtalk-workspace-cli
dws auth login
```

Token 留在系统钥匙串。

设置和会话发现会检查本机 `dws` 是否支持 `chat +recent-conversations`。命令不存在时，连接器提示更新 DWS，不会继续发现会话。

## 在 Regenic 里加载

```bash
export REGENIC_ROOT=/path/to/regenic
pnpm install
pnpm build
export REGENIC_CHANNEL_PLUGIN="$PWD"
```

安装卡片里选最近活跃、全部群和单聊，或自选会话。`dws` 可执行文件不在 `PATH` 上时，设置 `REGENIC_DWS_CLI`。Windows 支持 npm 安装的 `dws.cmd`，也可以指定 `dws.exe` 或 `bin/dws.js` 的完整路径。

- 选择“全部”会通过完整会话列表发现会话；“最近活跃”仍只使用最近会话。完整列表若只有 `openConversationId`、`conversationName`，不能据此判定群聊或单聊。
- 自选会话会结合最近会话元数据判定类型。完整列表只有 ID 和名称，或类型是 `UNKNOWN_TYPE` 时，不能据此当成群。这时只对这条已选会话调用 `+conversation-info --group`：`singleChat` 为 false 才按群用 `--group` 读取和回复。
- 已观察到的最近会话字段 `conversationId`、`latestMessageTime`、`name`、`nameKnown`、`type` 可通过 `type: "direct"` 判定单聊，但没有接收方 ID。`singleChat: true` 同样不补接收方 ID。这种单聊用 `--group <会话ID>` 读取和回复，不把消息发送人当成对方，也不猜测 userId。已经拿到对方 userId 时，读取和回复仍用 `--user`。
- 会话详情也确认不了类型时，会明确报不支持，不读取历史、不发送，也不会猜 ID。
- 会话发现或认证状态检查失败会明确报错，不会伪装成空会话列表或“未登录”。

## 连接身份

从 `dws profile list` 选择精确的 `corpId:userId`，在新增连接时填写。需要支持 `--profile` 和 `auth status --readonly --format json` 的 DWS。连接器逐次核对企业及用户 ID，拒绝别名或单独的企业 ID。参见 [DWS 官方说明](https://github.com/DingTalk-Real-AI/dingtalk-workspace-cli)。

留空沿用共享登录。旧记录和游标保持不变，不自动归入新账号。独立连接按安装实例区分会话、消息和访问范围，目录、同步、发送和媒体操作固定使用指定配置。更换身份请新增连接。撤权或绑定不匹配时请恢复原登录，避免在运行中重命名或替换配置。

本地测试使用模拟 CLI。部署时配合 [Regenic 核心更新](https://github.com/regenic-ai/regenic/pull/574)，并用测试账号验证登录、历史同步、发送和附件。
