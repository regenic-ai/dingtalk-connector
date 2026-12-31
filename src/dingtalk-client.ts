import { randomUUID } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import {
  DingTalkCliError,
  isDwsMissing,
  runDws,
  type DwsRunOptions,
} from "./dingtalk-cli";
import {
  dingtalkMentionLabels,
  dingtalkSelfIds,
  type DingTalkChatMode,
  type DingTalkConversation,
  type DingTalkInboundMessage,
  type DingTalkMentionMember,
  type DingTalkResourceRef,
} from "./dingtalk-message";
import type { DingTalkDownloadedFile, DingTalkDownloadType } from "./dingtalk-media";

export { DingTalkCliError };

const DOWNLOAD_TIMEOUT_MS = 60_000;
const UPLOAD_TIMEOUT_MS = 120_000;

async function firstFile(directory: string): Promise<string | undefined> {
  const entries = await readdir(directory, { recursive: true });
  for (const entry of entries.sort()) {
    if (basename(entry).startsWith(".")) {
      continue;
    }
    if ((await stat(join(directory, entry))).isFile()) {
      return entry;
    }
  }
  return undefined;
}
export type { DwsRunOptions };

export interface DingTalkHistoryPage {
  items: DingTalkInboundMessage[];
  has_more: boolean;
  /** Lower or upper time boundary dws hands back for the next page. */
  next_time?: string;
}

export interface DingTalkHistoryRequest {
  conversation_id: string;
  chat_mode?: DingTalkChatMode;
  peer_user_id?: string;
  /** `older` reads backwards from `time` (or now); `newer` reads forwards from `time`. */
  direction: "older" | "newer";
  time?: string;
  limit?: number;
  timeout_ms?: number;
  signal?: AbortSignal;
}

export interface DingTalkUnread {
  conversation_id: string;
  unread_count?: number;
  mentioned?: boolean;
}

export interface DingTalkMemberPage {
  items: DingTalkMentionMember[];
  complete: boolean;
}

export interface DingTalkSendFile {
  filename: string;
  bytes: Uint8Array;
}

/** `--text`, `--markdown` and `--file` are mutually exclusive on `+messages-send`. */
export interface DingTalkSendInput {
  conversation_id: string;
  chat_mode?: DingTalkChatMode;
  peer_user_id?: string;
  text?: string;
  /** Local images are `![alt](./name)` inside this body. `local_files` are written beside it. */
  markdown?: string;
  local_files?: readonly DingTalkSendFile[];
  /** One ordinary file. Audio and video bytes use this too, not a voice message. */
  file?: DingTalkSendFile;
  idempotency_key?: string;
  at_open_dingtalk_ids?: readonly string[];
  at_all?: boolean;
}

export interface DingTalkSendResult {
  /** openMessageId when dws reports one, else its openTaskId or our idempotency key. */
  message_id: string;
  /** Only a real openMessageId; history rows can be matched against it. */
  channel_message_id?: string;
}

export const DINGTALK_PAGE_SIZE = 50;

export interface DingTalkImClient {
  listMessages(input: DingTalkHistoryRequest): Promise<DingTalkHistoryPage>;
  listRecentConversations(
    kinds?: readonly DingTalkChatMode[],
  ): Promise<DingTalkConversation[]>;
  listAllConversations(
    kinds?: readonly DingTalkChatMode[],
  ): Promise<DingTalkConversation[]>;
  /**
   * Confirms one already-selected conversation. `+conversation-list` often has
   * only an id and a name, and `UNKNOWN_TYPE` is not a group. `singleChat: false`
   * reads and sends with `--group`. `singleChat: true` without a peer still reads
   * and sends with `--group <openConversationId>`. A known peer keeps `--user`.
   */
  conversationInfo?(conversationId: string): Promise<DingTalkConversation | undefined>;
  describeConversation(conversationId: string): DingTalkConversation | undefined;
  /** Full member list. `complete: false` means names must not be turned into mentions. */
  listChatMembers?(conversationId: string): Promise<DingTalkMemberPage>;
  sendText(input: DingTalkSendInput): Promise<DingTalkSendResult>;
  selfUserId(): Promise<string | undefined>;
  /** Every id dws uses for the logged-in user. Optional so older test doubles still work. */
  selfIdentityIds?(): Promise<readonly string[]>;
  listUnread(): Promise<DingTalkUnread[]>;
  markRead(input: { conversation_id: string; message_id?: string }): Promise<void>;
  downloadResource?(input: DingTalkDownloadRequest): Promise<DingTalkDownloadedFile>;
}

export interface DingTalkDownloadRequest {
  conversation_id: string;
  message_id: string;
  resource_id: string;
  type: DingTalkDownloadType;
  signal?: AbortSignal;
}

export class DwsCliClient implements DingTalkImClient {
  private readonly known = new Map<string, DingTalkConversation>();
  private selfIds: string[] | undefined;

  private readonly options: DwsRunOptions;
  constructor(options: DwsRunOptions = {}) {
    this.options = { ...options };
  }

  async listMessages(input: DingTalkHistoryRequest): Promise<DingTalkHistoryPage> {
    const args = [
      "chat",
      "+chat-messages",
      ...this.routingArgs(input),
      "--no-reactions",
      "--direction",
      input.direction,
      "--limit",
      String(input.limit ?? DINGTALK_PAGE_SIZE),
    ];
    if (input.time) {
      args.push("--time", input.time);
    }
    const payload = await runDws(args, this.runOptions(input));
    const items = readMessages(payload).flatMap((message) => {
      const parsed = messageFromCli(message, input.conversation_id);
      return parsed ? [parsed] : [];
    });
    const page = readPage(payload);
    return {
      items,
      has_more: page.has_more,
      ...(page.next_time ? { next_time: page.next_time } : {}),
    };
  }

  async listRecentConversations(
    kinds?: readonly DingTalkChatMode[],
  ): Promise<DingTalkConversation[]> {
    const payload = await runDws(
      ["chat", "+recent-conversations"],
      this.options,
    );
    return this.remember(readConversations(payload, kinds));
  }

  async listAllConversations(
    kinds?: readonly DingTalkChatMode[],
  ): Promise<DingTalkConversation[]> {
    const payload = await runDws(
      ["chat", "+conversation-list", "--page-all"],
      this.options,
    );
    return this.remember(readConversations(payload, kinds));
  }

  async conversationInfo(conversationId: string): Promise<DingTalkConversation | undefined> {
    const id = conversationId.trim();
    if (!id) {
      return undefined;
    }
    const payload = await runDws(
      ["chat", "+conversation-info", "--group", id],
      this.options,
    );
    const parsed = conversationFromInfo(payload, id);
    if (!parsed) {
      return undefined;
    }
    this.remember([parsed]);
    return this.describeConversation(id);
  }

  describeConversation(conversationId: string): DingTalkConversation | undefined {
    return this.known.get(conversationId);
  }

  async listChatMembers(conversationId: string): Promise<DingTalkMemberPage> {
    const id = conversationId.trim();
    const payload = await runDws(
      ["chat", "+chat-members-list", "--group", id],
      this.options,
    );
    return readChatMembers(payload);
  }

  async sendText(input: DingTalkSendInput): Promise<DingTalkSendResult> {
    const key = input.idempotency_key?.trim() || randomUUID();
    const body = sendBodyArgs(input);
    const directory = body.files.length > 0
      ? await mkdtemp(join(tmpdir(), "regenic-dingtalk-up-"))
      : undefined;
    try {
      if (directory) {
        for (const file of body.files) {
          await writeFile(join(directory, file.filename), file.bytes);
        }
      }
      const args = [
        "chat",
        "+messages-send",
        "--as",
        "user",
        ...this.routingArgs(input),
        ...body.args,
        ...(input.at_open_dingtalk_ids?.length
          ? ["--at-open-dingtalk-ids", input.at_open_dingtalk_ids.join(",")]
          : []),
        ...(input.at_all ? ["--at-all"] : []),
        "--idempotency-key",
        key,
        "--ai-tag=false",
        "--yes",
      ];
      const payload = await runDws(args, directory
        ? { ...this.options, cwd: directory, timeout_ms: UPLOAD_TIMEOUT_MS }
        : this.options);
      const taskId = findString(payload, ["openTaskId", "taskId"]);
      const messageId = sentMessageId(payload, key, taskId)
        ?? (taskId ? await this.messageIdForTask(taskId) : undefined);
      if (messageId) {
        return { message_id: messageId, channel_message_id: messageId };
      }
      return { message_id: taskId ?? key };
    } finally {
      if (directory) {
        await rm(directory, { recursive: true, force: true });
      }
    }
  }

  /** A send often returns only openTaskId. History uses openMessageId, so the two must be joined. */
  private async messageIdForTask(taskId: string): Promise<string | undefined> {
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const payload = await runDws(
        ["chat", "+messages-query-send-status", "--open-task-id", taskId],
        this.options,
      );
      const messageId = sentMessageId(payload, undefined, taskId);
      if (messageId) {
        return messageId;
      }
      const status = findString(payload, ["sendStatus"])?.toLowerCase();
      if (!status || !PENDING_SEND_STATUS.has(status) || attempt === 3) {
        return undefined;
      }
      await delay(200 * (attempt + 1));
    }
    return undefined;
  }

  async selfUserId(): Promise<string | undefined> {
    const ids = await this.selfIdentityIds();
    return ids[0];
  }

  async selfIdentityIds(): Promise<readonly string[]> {
    if (this.selfIds && this.selfIds.length > 0) {
      return this.selfIds;
    }
    try {
      const payload = await runDws(["contact", "user", "get-self"], this.options);
      const ids = dingtalkSelfIds(payload);
      if (ids.length > 0) {
        this.selfIds = ids;
      }
      return ids;
    } catch {
      return [];
    }
  }

  async listUnread(): Promise<DingTalkUnread[]> {
    const payload = await runDws(["chat", "+unread-chats"], this.options);
    return readUnread(payload);
  }

  async markRead(input: { conversation_id: string; message_id?: string }): Promise<void> {
    const messageId = input.message_id?.trim()
      || (await this.listMessages({
        conversation_id: input.conversation_id,
        direction: "older",
        limit: 1,
      })).items.at(-1)?.msg_id;
    if (!messageId) {
      return;
    }
    await runDws(
      [
        "chat",
        "+conversation-mark-read",
        "--conversation-id",
        input.conversation_id,
        "--message-id",
        messageId,
        "--yes",
      ],
      this.options,
    );
  }

  async downloadResource(input: DingTalkDownloadRequest): Promise<DingTalkDownloadedFile> {
    const directory = await mkdtemp(join(tmpdir(), "regenic-dingtalk-dl-"));
    try {
      const args = [
        "chat",
        "+messages-resource-download",
        "--resource-id",
        input.resource_id,
        "--type",
        input.type,
        "--output",
        ".",
      ];
      if (input.type !== "fileId") {
        args.push("--message-id", input.message_id, "--open-conversation-id", input.conversation_id);
      }
      await runDws(args, {
        ...this.runOptions({ timeout_ms: DOWNLOAD_TIMEOUT_MS, signal: input.signal }),
        cwd: directory,
      });
      const file = await firstFile(directory);
      if (!file) {
        throw new DingTalkCliError("dws download wrote no file");
      }
      return {
        bytes: new Uint8Array(await readFile(join(directory, file))),
        filename: basename(file),
      };
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }

  private runOptions(input: { timeout_ms?: number; signal?: AbortSignal }): DwsRunOptions {
    return {
      ...this.options,
      ...(input.timeout_ms ? { timeout_ms: input.timeout_ms } : {}),
      ...(input.signal ? { signal: input.signal } : {}),
    };
  }

  private routingArgs(input: {
    conversation_id: string;
    chat_mode?: DingTalkChatMode;
    peer_user_id?: string;
  }): string[] {
    const described = this.describeConversation(input.conversation_id);
    const chatMode = input.chat_mode ?? described?.chat_mode;
    const peerUserId = (input.peer_user_id ?? described?.peer_user_id)?.trim();
    if (chatMode === "p2p" && peerUserId) {
      return ["--user", peerUserId];
    }
    return ["--group", input.conversation_id];
  }

  private remember(conversations: DingTalkConversation[]): DingTalkConversation[] {
    for (const conversation of conversations) {
      const prev = this.known.get(conversation.conversation_id);
      this.known.set(conversation.conversation_id, {
        conversation_id: conversation.conversation_id,
        name: conversation.name ?? prev?.name,
        chat_mode: conversation.chat_mode ?? prev?.chat_mode,
        ...(conversation.peer_user_id || prev?.peer_user_id
          ? { peer_user_id: conversation.peer_user_id ?? prev?.peer_user_id }
          : {}),
      });
    }
    return conversations;
  }
}

export interface DwsAuthProbe {
  installed: boolean;
  authenticated: boolean;
}

export async function probeDwsAuth(options: DwsRunOptions = {}): Promise<DwsAuthProbe> {
  try {
    const payload = await runDws(["auth", "status"], options);
    return { installed: true, authenticated: authLooksReady(payload) };
  } catch (error) {
    if (isDwsMissing(error)) {
      return { installed: false, authenticated: false };
    }
    throw error;
  }
}

// Peer routing and the self lookup belong to one installation generation.
type ClientOwner = { org_id: string; id: string; updated_at?: string };
const clients = new Map<string, { key: string; client: DwsCliClient }>();
let runOverride: DwsRunOptions | undefined;

function ownerKey(owner: ClientOwner): string {
  return JSON.stringify([owner.org_id, owner.id]);
}

export function releaseDwsClient(owner: ClientOwner): void {
  clients.delete(ownerKey(owner));
}

export function setDwsRunOptionsForTests(options?: DwsRunOptions): void {
  runOverride = options;
  clients.clear();
}

export function resetDwsClientsForTests(): void {
  setDwsRunOptionsForTests();
}

export function dwsClientFor(options: DwsRunOptions = {}, owner?: ClientOwner): DingTalkImClient {
  const merged = {
    ...options, ...runOverride,
    env: { ...options.env, ...runOverride?.env },
  };
  // Catalog discovery has no owner and must never seed installation routing.
  if (!owner || merged.spawn) return new DwsCliClient(merged);
  const id = ownerKey(owner);
  const key = JSON.stringify([owner.updated_at, merged.command, merged.env.REGENIC_DWS_CLI, merged.profile, merged.expectedRef]);
  const existing = clients.get(id);
  if (existing?.key === key) return existing.client;
  const client = new DwsCliClient(merged);
  clients.set(id, { key, client });
  return client;
}

function sendBodyArgs(input: DingTalkSendInput): { args: string[]; files: DingTalkSendFile[] } {
  const markdown = input.markdown?.trim();
  const text = input.text?.trim();
  const file = input.file ? namedSendFile(input.file) : undefined;
  const images = (input.local_files ?? []).map(namedSendFile);
  const chosen = [markdown, text, file].filter((item) => item !== undefined && item !== "");
  if (chosen.length !== 1) {
    throw new DingTalkCliError("DingTalk send needs one of text, markdown, or a file");
  }
  if (images.length > 0 && !markdown) {
    throw new DingTalkCliError("DingTalk images belong in the markdown body");
  }
  if (file) {
    return {
      args: ["--msg-type", "file", "--file", `./${file.filename}`],
      files: [file],
    };
  }
  if (markdown) {
    return { args: ["--markdown", input.markdown ?? markdown], files: images };
  }
  return { args: ["--text", input.text ?? text ?? ""], files: [] };
}

function namedSendFile(file: DingTalkSendFile): DingTalkSendFile {
  const filename = file.filename.trim();
  if (
    !filename
    || filename.includes("/")
    || filename.includes("\\")
    || filename === "."
    || filename === ".."
  ) {
    throw new DingTalkCliError("DingTalk attachment name is not a relative file");
  }
  if (file.bytes.byteLength === 0) {
    throw new DingTalkCliError("DingTalk send dropped an attachment without bytes");
  }
  return { filename, bytes: file.bytes };
}

function authLooksReady(payload: unknown): boolean {
  const record = asRecord(payload);
  const nested = asRecord(record?.data) ?? record;
  if (!nested) {
    return false;
  }
  if (nested.authenticated === true || nested.loggedIn === true || nested.ready === true) {
    return true;
  }
  const status = stringValue(nested.status)?.toLowerCase();
  if (status === "ok" || status === "ready" || status === "logged_in" || status === "authenticated") {
    return true;
  }
  return Boolean(findString(payload, ["userId", "userid"]));
}

export function messageFromCli(
  raw: unknown,
  fallbackConversationId: string,
): DingTalkInboundMessage | undefined {
  const record = asRecord(raw);
  if (!record) {
    return undefined;
  }
  const messageId = stringValue(record.messageId) ?? stringValue(record.openMessageId) ?? stringValue(record.msgId);
  const conversationId = stringValue(record.conversationId) ?? fallbackConversationId;
  const msgType = stringValue(record.messageType) ?? stringValue(record.msgtype) ?? "text";
  const rawText = messageText(record) ?? "";
  const resources = withoutPlaceholderResources(resourceRefs(record.resourceRefs), rawText);
  const stripped = stripImagePlaceholders(rawText);
  const removedPlaceholder = stripped !== rawText.trim();
  const text = stripped
    || (removedPlaceholder && resources.length > 0 ? "" : placeholderText(msgType, resources) ?? "");
  const createAt = timeToMillis(record.createTime ?? record.createAt);
  if (!messageId || !conversationId || createAt === undefined || (!text && resources.length === 0)) {
    return undefined;
  }
  const senderId = stringValue(record.senderId) ?? stringValue(asRecord(record.sender)?.id) ?? stringValue(record.sender);
  if (!senderId) {
    return undefined;
  }
  const senderLabel = stringValue(asRecord(record.sender)?.name)
    ?? (typeof record.sender === "string" && record.sender !== senderId ? stringValue(record.sender) : undefined)
    ?? stringValue(record.senderNick);
  const chatMode = chatModeOf(record.conversationType ?? record.chatType);
  const peer = chatMode === "p2p" ? senderId : undefined;
  return {
    msg_id: messageId,
    conversation_id: conversationId,
    ...(stringValue(record.conversationTitle) ? { conversation_title: stringValue(record.conversationTitle) } : {}),
    ...(chatMode ? { chat_mode: chatMode } : {}),
    create_at: createAt,
    sender_id: senderId,
    ...(senderLabel ? { sender_label: senderLabel } : {}),
    ...(peer ? { peer_user_id: peer } : {}),
    text,
    msg_type: msgType,
    ...(senderType(record) ? { sender_type: senderType(record) } : {}),
    ...(stringValue(record.threadId) ? { thread_id: stringValue(record.threadId) } : {}),
    ...(resources.length > 0 ? { resources } : {}),
  };
}

function resourceRefs(value: unknown): DingTalkResourceRef[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.flatMap((entry) => {
    const ref = asRecord(entry);
    const id = stringValue(ref?.resourceId)
      ?? stringValue(ref?.mediaId)
      ?? stringValue(ref?.fileId)
      ?? stringValue(ref?.id);
    if (!ref || !id) {
      return [];
    }
    const type = stringValue(ref.type) ?? stringValue(ref.resourceType) ?? stringValue(ref.kind);
    const name = stringValue(ref.fileName) ?? stringValue(ref.name) ?? stringValue(ref.filename);
    return [{
      resource_id: id,
      ...(type ? { type } : {}),
      ...(name ? { name } : {}),
    }];
  });
}

const PLACEHOLDER_BY_TYPE: Record<string, string> = {
  picture: "[image]",
  image: "[image]",
  photo: "[image]",
  video: "[video]",
  audio: "[voice]",
  voice: "[voice]",
  file: "[file]",
};

function placeholderText(msgType: string, resources: DingTalkResourceRef[]): string | undefined {
  const named = resources.find((ref) => ref.name)?.name;
  const label = PLACEHOLDER_BY_TYPE[msgType.toLowerCase()]
    ?? (resources.length > 0 ? PLACEHOLDER_BY_TYPE[resources[0]?.type?.toLowerCase() ?? ""] ?? "[attachment]" : undefined);
  if (!label) {
    return undefined;
  }
  return named ? `${label} ${named}` : label;
}

function messageText(record: Record<string, unknown>): string | undefined {
  const direct = stringValue(record.text) ?? stringValue(record.content);
  if (direct) {
    return direct;
  }
  const text = asRecord(record.text);
  return stringValue(text?.content);
}

/** dws projects one image as `[图片消息](mediaId=…)`, then also lists that id and the real image. */
const IMAGE_PLACEHOLDER = "\\[(?:图片消息|图片)\\]\\(mediaId=([^\\s)]+)\\)";

function imagePlaceholderPattern(): RegExp {
  return new RegExp(IMAGE_PLACEHOLDER, "gu");
}

function imagePlaceholderIds(text: string): Set<string> {
  return new Set(
    [...text.matchAll(imagePlaceholderPattern())]
      .map((match) => match[1])
      .filter((id): id is string => Boolean(id)),
  );
}

function stripImagePlaceholders(text: string): string {
  return text
    .replace(imagePlaceholderPattern(), "")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function withoutPlaceholderResources(
  resources: DingTalkResourceRef[],
  text: string,
): DingTalkResourceRef[] {
  const cited = imagePlaceholderIds(text);
  if (cited.size === 0) {
    return resources;
  }
  const rest = resources.filter((ref) => !cited.has(ref.resource_id));
  return rest.length > 0 ? rest : resources;
}

function senderType(record: Record<string, unknown>): string | undefined {
  return stringValue(record.senderType) ?? stringValue(asRecord(record.sender)?.sender_type);
}

function readMessages(payload: unknown): unknown[] {
  const record = asRecord(payload);
  const nested = asRecord(record?.data) ?? asRecord(record?.result) ?? record;
  const messages = nested?.messages ?? nested?.items;
  return Array.isArray(messages) ? messages : [];
}

function readPage(payload: unknown): { has_more: boolean; next_time?: string } {
  const record = asRecord(payload);
  const nested = asRecord(record?.data) ?? asRecord(record?.result) ?? record;
  const hasMore = nested?.hasMore === true || nested?.has_more === true;
  const nextPage = nested?.nextPage;
  const next = stringValue(asRecord(nextPage)?.time) ?? stringValue(nextPage);
  return {
    has_more: hasMore,
    ...(next ? { next_time: next } : {}),
  };
}

function readConversations(
  payload: unknown,
  kinds?: readonly DingTalkChatMode[],
): DingTalkConversation[] {
  const records = collectRecords(payload, ["conversations", "items", "chats", "groups"]);
  return records.flatMap((record) => {
    const conversationId = stringValue(record.openConversationId)
      ?? stringValue(record.conversationId)
      ?? stringValue(record.chatId);
    if (!conversationId) {
      return [];
    }
    const chatMode = chatModeOf(record.conversationType ?? record.chatType ?? record.type ?? record.kind);
    if (kinds && chatMode && !kinds.includes(chatMode)) {
      return [];
    }
    const name = stringValue(record.title) ?? stringValue(record.name)
      ?? stringValue(record.conversationTitle) ?? stringValue(record.conversationName);
    const peer = stringValue(record.peerUserId)
      ?? stringValue(record.peerId)
      ?? stringValue(record.targetUserId)
      ?? stringValue(record.userId);
    return [{
      conversation_id: conversationId,
      ...(name ? { name } : {}),
      ...(chatMode ? { chat_mode: chatMode } : {}),
      ...(chatMode === "p2p" && peer ? { peer_user_id: peer } : {}),
    }];
  });
}

function conversationFromInfo(
  payload: unknown,
  conversationId: string,
): DingTalkConversation | undefined {
  const record = asRecord(payload);
  const nested = asRecord(record?.result) ?? asRecord(record?.data) ?? record;
  const info = asRecord(nested?.conversationInfo);
  if (!info || typeof info.singleChat !== "boolean") {
    return undefined;
  }
  const reportedId = stringValue(info.openConversationId);
  if (reportedId && reportedId !== conversationId) {
    return undefined;
  }
  const name = stringValue(info.title);
  if (info.singleChat) {
    const peer = stringValue(info.peerUserId)
      ?? stringValue(info.peerId)
      ?? stringValue(info.targetUserId);
    return {
      conversation_id: conversationId,
      ...(name ? { name } : {}),
      chat_mode: "p2p",
      ...(peer ? { peer_user_id: peer } : {}),
    };
  }
  return {
    conversation_id: conversationId,
    ...(name ? { name } : {}),
    chat_mode: "group",
  };
}

function readChatMembers(payload: unknown): DingTalkMemberPage {
  const record = asRecord(payload) ?? {};
  const rows = [...arrayRecords(record.users), ...arrayRecords(record.bots)];
  const items: DingTalkMentionMember[] = [];
  for (const row of rows) {
    const id = stringValue(row.openDingtalkId)
      ?? stringValue(row.openDingTalkId)
      ?? stringValue(row.open_dingtalk_id);
    if (!id) {
      continue;
    }
    for (const name of dingtalkMentionLabels({
      group_nick: stringValue(row.memberGroupNick),
      nick: stringValue(row.nick),
      member_nick: stringValue(row.memberNick),
      name: stringValue(row.name),
    })) {
      items.push({ id, name });
    }
  }
  return { items, complete: memberPageComplete(record) };
}

function memberPageComplete(record: Record<string, unknown>): boolean {
  if (record.complete !== true || record.hasMore === true || record.partial === true) {
    return false;
  }
  if (Array.isArray(record.failures) && record.failures.length > 0) {
    return false;
  }
  const users = asRecord(asRecord(record.buckets)?.users);
  return users?.complete !== false;
}

function arrayRecords(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.flatMap((entry) => {
    const row = asRecord(entry);
    return row ? [row] : [];
  });
}

function readUnread(payload: unknown): DingTalkUnread[] {
  return collectRecords(payload, ["conversations", "items", "chats", "unread"]).flatMap((record) => {
    const conversationId = stringValue(record.openConversationId)
      ?? stringValue(record.conversationId);
    if (!conversationId) {
      return [];
    }
    const count = numberValue(record.unreadCount ?? record.unread_count ?? record.count);
    return [{
      conversation_id: conversationId,
      ...(count !== undefined ? { unread_count: count } : {}),
      ...(record.mentioned === true || record.atMe === true ? { mentioned: true } : {}),
    }];
  });
}

function collectRecords(payload: unknown, keys: string[]): Record<string, unknown>[] {
  const record = asRecord(payload);
  const nested = asRecord(record?.data) ?? asRecord(record?.result) ?? record;
  if (!nested) {
    return [];
  }
  for (const key of keys) {
    const value = nested[key];
    if (Array.isArray(value)) {
      return value.flatMap((entry) => {
        const item = asRecord(entry);
        return item ? [item] : [];
      });
    }
  }
  return [];
}

function chatModeOf(value: unknown): DingTalkChatMode | undefined {
  const raw = stringValue(value)?.toLowerCase();
  if (!raw) {
    return undefined;
  }
  if (raw === "1" || raw === "p2p" || raw === "direct" || raw === "single" || raw === "dm") {
    return "p2p";
  }
  if (raw === "2" || raw === "group" || raw === "chat") {
    return "group";
  }
  return undefined;
}

export function timeToMillis(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return value < 1e12 ? Math.trunc(value * 1000) : Math.trunc(value);
  }
  if (typeof value === "string" && value.trim()) {
    const numeric = Number(value);
    if (Number.isFinite(numeric) && numeric > 0) {
      return timeToMillis(numeric);
    }
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
  }
  return undefined;
}

export function millisToIso(value: number): string {
  return new Date(value).toISOString();
}

const PENDING_SEND_STATUS = new Set([
  "pending",
  "processing",
  "sending",
  "queued",
  "running",
  "in_progress",
]);

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/** History rows use openMessageId. A task id or our idempotency key is not that id. */
export function sentMessageId(
  payload: unknown,
  idempotencyKey: string | undefined,
  taskId: string | undefined,
): string | undefined {
  const found = findString(payload, ["openMessageId", "messageId", "msgId"]);
  if (!found || found === idempotencyKey || found === taskId) {
    return undefined;
  }
  return found;
}

function findString(payload: unknown, keys: string[]): string | undefined {
  return walk(payload, keys, 0);
}

function walk(payload: unknown, keys: string[], depth: number): string | undefined {
  if (depth > 8) {
    return undefined;
  }
  if (Array.isArray(payload)) {
    for (const item of payload) {
      const nested = walk(item, keys, depth + 1);
      if (nested) {
        return nested;
      }
    }
    return undefined;
  }
  const record = asRecord(payload);
  if (!record) {
    return undefined;
  }
  for (const key of keys) {
    const value = stringValue(record[key]);
    if (value) {
      return value;
    }
  }
  for (const value of Object.values(record)) {
    const nested = walk(value, keys, depth + 1);
    if (nested) {
      return nested;
    }
  }
  return undefined;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function stringValue(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed || undefined;
}

function numberValue(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? Math.trunc(value) : undefined;
}
