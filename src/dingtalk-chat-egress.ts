import type {
  ContentPart,
  DeliveryReceipt,
  EgressAdapter,
  EgressCapabilities,
  SendIntent,
} from "@regenic/connector-contract";
import type { DingTalkImClient } from "./dingtalk-client";
import { DingTalkCliError } from "./dingtalk-cli";
import {
  DINGTALK_SOURCE,
  dingtalkMentionNameIndex,
  dingtalkMentionPlan,
  dingtalkPlainMentionNames,
  type DingTalkChatMode,
  type DingTalkMentionPlan,
} from "./dingtalk-message";

export interface DingTalkChatEgressOptions {
  installation_id: string;
  conversation_id: string;
  chat_mode?: DingTalkChatMode;
  peer_user_id?: string;
}

export class DingTalkChatEgress implements EgressAdapter {
  readonly source = DINGTALK_SOURCE;

  constructor(
    private readonly client: DingTalkImClient,
    private readonly options: DingTalkChatEgressOptions,
  ) {}

  capabilities(): EgressCapabilities {
    return { reply: true, edit: false, tombstone: false };
  }

  async send(intent: SendIntent): Promise<DeliveryReceipt> {
    if (intent.installation_id !== this.options.installation_id) {
      throw new DingTalkCliError("Send intent installation does not match the DingTalk adapter");
    }
    const text = textFromContentParts(intent.content);
    if (!text) {
      throw new DingTalkCliError("DingTalk send needs a text body");
    }
    const described = this.client.describeConversation(this.options.conversation_id);
    const mentions = await this.textWithMentions(text, described?.chat_mode);
    const sent = await this.client.sendText({
      conversation_id: this.options.conversation_id,
      chat_mode: this.options.chat_mode ?? described?.chat_mode,
      peer_user_id: this.options.peer_user_id ?? described?.peer_user_id,
      text: mentions.text,
      ...(mentions.at_open_dingtalk_ids.length
        ? { at_open_dingtalk_ids: mentions.at_open_dingtalk_ids }
        : {}),
      ...(mentions.at_all ? { at_all: true } : {}),
      ...(intent.idempotency_key ? { idempotency_key: intent.idempotency_key } : {}),
    });
    return {
      accepted: true,
      rpc_id: sent.message_id,
      ...(sent.channel_message_id ? { channel_message_ids: [sent.channel_message_id] } : {}),
    };
  }

  /**
   * `@名字` is not a DingTalk mention until it maps to one member of this
   * group. A direct chat has nobody to notify, and a failed or incomplete
   * member list leaves the text unchanged.
   */
  private async textWithMentions(
    text: string,
    describedMode: DingTalkChatMode | undefined,
  ): Promise<DingTalkMentionPlan> {
    const mode = this.options.chat_mode ?? describedMode;
    if (mode !== "group") {
      return { text, at_open_dingtalk_ids: [], at_all: false };
    }
    const pending = dingtalkPlainMentionNames(text);
    if (pending.length === 0 || typeof this.client.listChatMembers !== "function") {
      return dingtalkMentionPlan(text, new Map());
    }
    try {
      const listed = await this.client.listChatMembers(this.options.conversation_id);
      const names = listed.complete ? dingtalkMentionNameIndex(listed.items) : new Map();
      return dingtalkMentionPlan(text, names);
    } catch {
      return dingtalkMentionPlan(text, new Map());
    }
  }
}

export function textFromContentParts(content: ContentPart[]): string {
  const texts: string[] = [];
  for (const part of content) {
    if (part.role === "attachment") {
      throw new DingTalkCliError("DingTalk send cannot deliver attachments");
    }
    if (part.role === "body" && typeof part.text === "string" && part.text.trim()) {
      texts.push(part.text.trim());
    }
  }
  return texts.join("\n").trim();
}
