export const DINGTALK_SOURCE = "dingtalk";

export type DingTalkChatMode = "group" | "p2p";

export interface DingTalkConversation {
  conversation_id: string;
  name?: string;
  chat_mode?: DingTalkChatMode;
  peer_user_id?: string;
}

export interface DingTalkResourceRef {
  resource_id: string;
  type?: string;
  name?: string;
}

export interface DingTalkInboundMessage {
  msg_id: string;
  conversation_id: string;
  conversation_title?: string;
  chat_mode?: DingTalkChatMode;
  create_at: number;
  sender_id: string;
  sender_label?: string;
  peer_user_id?: string;
  text: string;
  msg_type: string;
  sender_type?: string;
  thread_id?: string;
  resources?: DingTalkResourceRef[];
}

/** Staff id and openDingTalkId both count. Message rows use whichever dws returns. */
export function dingtalkSelfIds(payload: unknown): string[] {
  const ids = new Set<string>();
  collectSelfIds(payload, ids, 0);
  return [...ids];
}

export function isDingTalkSelfSender(
  senderId: string | undefined,
  selfIds: readonly string[],
): boolean {
  const sender = senderId?.trim() ?? "";
  return sender.length > 0 && selfIds.some((id) => id === sender);
}

function collectSelfIds(payload: unknown, ids: Set<string>, depth: number): void {
  if (depth > 6) {
    return;
  }
  if (Array.isArray(payload)) {
    for (const item of payload) {
      collectSelfIds(item, ids, depth + 1);
    }
    return;
  }
  if (typeof payload !== "object" || payload === null) {
    return;
  }
  const record = payload as Record<string, unknown>;
  for (const key of ["userId", "userid", "openDingTalkId", "open_dingtalk_id"]) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) {
      ids.add(value.trim());
    }
  }
  for (const value of Object.values(record)) {
    collectSelfIds(value, ids, depth + 1);
  }
}

export function dingtalkConversationKind(
  chatMode: DingTalkChatMode | undefined,
): "group" | "direct" | undefined {
  if (chatMode === "p2p") {
    return "direct";
  }
  if (chatMode === "group") {
    return "group";
  }
  return undefined;
}

export function dingtalkSentMessageId(externalId: string): string | undefined {
  const marker = ":out:";
  const index = externalId.lastIndexOf(marker);
  if (index < 0) {
    return undefined;
  }
  const id = externalId.slice(index + marker.length).trim();
  if (!id || id === "local") {
    return undefined;
  }
  return id;
}

/** Inbox key is the text before the last colon, so the conversation id has to be in the external id. */
export function dingtalkRecordExternalId(conversationId: string, messageId: string): string {
  return `${conversationId}:${messageId}`;
}

/**
 * dws message id for a stored row. Local sends are `conversation:out:<task>`,
 * and that task id is not a history message. Mark-read must ignore it and
 * read the newest history row instead.
 */
export interface DingTalkMentionMember {
  id: string;
  name: string;
}

export interface DingTalkMentionPlan {
  text: string;
  at_open_dingtalk_ids: string[];
  at_all: boolean;
}

const DINGTALK_AT_TAG = /<@([^<>\s]+)>/g;
const MENTION_BOUNDARY = /[\s，。,.!！?？:：;；、)）\]]/u;

/**
 * DingTalk notifies only when the text contains `<@openDingTalkId>` and the
 * send also passes that id. A typed `@名字` stays ordinary text until it
 * matches exactly one member of this chat. `@所有人` mentions everyone.
 * A parenthetical nick such as `熊志健（Jay）` also matches `熊志健` and `Jay`
 * when that shorter form still belongs to one person.
 */
export function dingtalkMentionPlan(
  text: string,
  names: ReadonlyMap<string, string>,
): DingTalkMentionPlan {
  const rewritten = rewriteOutsideAtTags(text, (part) => replacePlainMentions(part, names));
  const ids: string[] = [];
  let atAll = false;
  const pattern = new RegExp(DINGTALK_AT_TAG.source, "g");
  let match = pattern.exec(rewritten);
  while (match) {
    const id = match[1]?.trim() ?? "";
    if (id === "all") {
      atAll = true;
    } else if (id && !ids.includes(id)) {
      ids.push(id);
    }
    match = pattern.exec(rewritten);
  }
  return { text: rewritten, at_open_dingtalk_ids: ids, at_all: atAll };
}

/** Names still written as `@名字`, excluding `@所有人` and text already inside `<@…>`. */
export function dingtalkPlainMentionNames(text: string): string[] {
  const found = new Set<string>();
  rewriteOutsideAtTags(text, (part) => {
    let index = 0;
    while (index < part.length) {
      if (part[index] !== "@") {
        index += 1;
        continue;
      }
      const prefix = index === 0 ? "" : part[index - 1];
      if (prefix && isMentionPrefixBlocked(prefix)) {
        index += 1;
        continue;
      }
      const rest = part.slice(index + 1);
      const everyone = everyoneTokenLength(rest);
      if (everyone) {
        index += 1 + everyone;
        continue;
      }
      const token = plainMentionToken(rest);
      if (token) {
        found.add(token);
        index += 1 + token.length;
        continue;
      }
      index += 1;
    }
    return part;
  });
  return [...found];
}

/** Drops blank ids and names shared by more than one member. */
export function dingtalkMentionNameIndex(
  members: readonly { id?: string; name?: string }[],
): Map<string, string> {
  const counts = new Map<string, number>();
  for (const member of members) {
    const name = member.name?.trim() ?? "";
    const id = member.id?.trim() ?? "";
    if (!name || !id) {
      continue;
    }
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  const index = new Map<string, string>();
  for (const member of members) {
    const name = member.name?.trim() ?? "";
    const id = member.id?.trim() ?? "";
    if (name && id && counts.get(name) === 1) {
      index.set(name, id);
    }
  }
  return index;
}

/** Display names a member can be @-mentioned by, including a unique parenthetical alias. */
export function dingtalkMentionLabels(fields: {
  group_nick?: string;
  nick?: string;
  member_nick?: string;
  name?: string;
}): string[] {
  const raw = [fields.group_nick, fields.nick, fields.member_nick, fields.name]
    .map((value) => value?.trim() ?? "")
    .filter((value) => value.length > 0);
  const labels = new Set<string>(raw);
  for (const value of raw) {
    const match = /^(.*?)[（(]([^()（）]+)[）)]$/.exec(value);
    if (!match) {
      continue;
    }
    const base = match[1]?.trim() ?? "";
    const inside = match[2]?.trim() ?? "";
    if (base.length >= 2) {
      labels.add(base);
    }
    if (inside.length >= 2) {
      labels.add(inside);
    }
  }
  return [...labels];
}

export function dingtalkChannelMessageId(
  conversationId: string,
  externalId: string | undefined,
): string | undefined {
  const raw = externalId?.trim();
  if (!raw || raw.includes(":out:")) {
    return undefined;
  }
  const prefix = `${conversationId}:`;
  const id = (raw.startsWith(prefix) ? raw.slice(prefix.length) : raw).trim();
  if (!id || id === "local" || id.startsWith("out:")) {
    return undefined;
  }
  return id;
}

function replacePlainMentions(part: string, names: ReadonlyMap<string, string>): string {
  const ordered = [...names.keys()].filter((name) => name.length > 0)
    .sort((left, right) => right.length - left.length);
  let out = "";
  for (let index = 0; index < part.length; index += 1) {
    if (part[index] !== "@") {
      out += part[index];
      continue;
    }
    const prefix = index === 0 ? "" : part[index - 1];
    if (prefix && isMentionPrefixBlocked(prefix)) {
      out += "@";
      continue;
    }
    const rest = part.slice(index + 1);
    const everyone = everyoneTokenLength(rest);
    if (everyone) {
      out += "<@all>";
      index += everyone;
      continue;
    }
    const name = ordered.find((candidate) =>
      rest.startsWith(candidate) && isMentionBoundary(rest[candidate.length]),
    );
    const userId = name ? names.get(name) : undefined;
    if (!name || !userId) {
      out += "@";
      continue;
    }
    out += `<@${userId}>`;
    index += name.length;
  }
  return out;
}

function plainMentionToken(rest: string): string | undefined {
  let end = 0;
  while (end < rest.length && !isMentionBoundary(rest[end])) {
    end += 1;
  }
  const token = rest.slice(0, end).trim();
  if (!token || token.includes(".") || token.includes("/") || token.includes(":")) {
    return undefined;
  }
  return token;
}

function rewriteOutsideAtTags(text: string, rewrite: (part: string) => string): string {
  const pattern = new RegExp(DINGTALK_AT_TAG.source, "g");
  let out = "";
  let last = 0;
  let match = pattern.exec(text);
  while (match) {
    out += rewrite(text.slice(last, match.index));
    out += match[0];
    last = match.index + match[0].length;
    match = pattern.exec(text);
  }
  return out + rewrite(text.slice(last));
}

function everyoneTokenLength(rest: string): number | undefined {
  if (rest.startsWith("所有人") && isMentionBoundary(rest["所有人".length])) {
    return "所有人".length;
  }
  return undefined;
}

function isMentionPrefixBlocked(prefix: string): boolean {
  return prefix === "." || prefix === "．" || prefix === "-" || prefix === "_" || /[\w@]/.test(prefix);
}

function isMentionBoundary(char: string | undefined): boolean {
  return char === undefined || MENTION_BOUNDARY.test(char);
}
