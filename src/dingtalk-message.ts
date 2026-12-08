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
