import type {
  ContentPart,
  DeliveryReceipt,
  EgressAdapter,
  EgressCapabilities,
  SendIntent,
} from "@regenic/connector-contract";
import type { DingTalkImClient, DingTalkSendFile, DingTalkSendResult } from "./dingtalk-client";
import { DingTalkCliError } from "./dingtalk-cli";
import { MAX_DINGTALK_ATTACHMENT_BYTES } from "./dingtalk-media";
import {
  DINGTALK_SOURCE,
  dingtalkMentionNameIndex,
  dingtalkMentionPlan,
  dingtalkPlainMentionNames,
  type DingTalkChatMode,
  type DingTalkMentionPlan,
} from "./dingtalk-message";

const IMAGE_MEDIA = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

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
    const parts = outgoingPartsFromContent(intent.content);
    if (!parts.text && parts.images.length === 0 && parts.files.length === 0) {
      throw new DingTalkCliError("DingTalk send needs a text body or attachment");
    }
    const described = this.client.describeConversation(this.options.conversation_id);
    const target = {
      conversation_id: this.options.conversation_id,
      chat_mode: this.options.chat_mode ?? described?.chat_mode,
      peer_user_id: this.options.peer_user_id ?? described?.peer_user_id,
    };
    const sent: DingTalkSendResult[] = [];
    if (parts.text || parts.images.length > 0) {
      const mentions = parts.text
        ? await this.textWithMentions(parts.text, described?.chat_mode)
        : { text: "", at_open_dingtalk_ids: [] as string[], at_all: false };
      const mentionFlags = {
        ...(mentions.at_open_dingtalk_ids.length
          ? { at_open_dingtalk_ids: mentions.at_open_dingtalk_ids }
          : {}),
        ...(mentions.at_all ? { at_all: true } : {}),
        ...(intent.idempotency_key ? { idempotency_key: intent.idempotency_key } : {}),
      };
      await this.deliver(sent, () => parts.images.length > 0
        ? this.client.sendText({
            ...target,
            markdown: markdownWithImages(mentions.text, parts.images),
            local_files: parts.images,
            ...mentionFlags,
          })
        : this.client.sendText({
            ...target,
            text: mentions.text,
            ...mentionFlags,
          }));
    }
    for (const [index, file] of parts.files.entries()) {
      await this.deliver(sent, () => this.client.sendText({
        ...target,
        file,
        ...(intent.idempotency_key
          ? { idempotency_key: `${intent.idempotency_key}:file:${index}` }
          : {}),
      }));
    }
    const channelMessageIds = sent.flatMap((item) =>
      item.channel_message_id ? [item.channel_message_id] : [],
    );
    const rpcId = sent[0]?.message_id;
    if (!rpcId) {
      throw new DingTalkCliError("DingTalk send did not return a message id");
    }
    return {
      accepted: true,
      rpc_id: rpcId,
      ...(channelMessageIds.length > 0 ? { channel_message_ids: channelMessageIds } : {}),
    };
  }

  /**
   * A later file must still be attempted after an earlier one is already in
   * the chat. The host will not retry a request once this method throws.
   */
  private async deliver(
    sent: DingTalkSendResult[],
    send: () => Promise<DingTalkSendResult>,
  ): Promise<void> {
    try {
      sent.push(await send());
    } catch (error) {
      if (sent.length === 0) {
        throw error;
      }
    }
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
  return outgoingPartsFromContent(content).text;
}

export function outgoingPartsFromContent(content: ContentPart[]): {
  text: string;
  images: DingTalkSendFile[];
  files: DingTalkSendFile[];
} {
  const texts: string[] = [];
  const images: DingTalkSendFile[] = [];
  const files: DingTalkSendFile[] = [];
  for (const part of content) {
    if (part.role === "body" && typeof part.text === "string" && part.text.trim()) {
      texts.push(part.text.trim());
      continue;
    }
    if (part.role !== "attachment") {
      continue;
    }
    if (!part.bytes || part.bytes.byteLength === 0) {
      throw new DingTalkCliError("DingTalk send dropped an attachment without bytes");
    }
    if (part.bytes.byteLength > MAX_DINGTALK_ATTACHMENT_BYTES) {
      throw new DingTalkCliError("DingTalk attachment exceeds 8 MB");
    }
    const file: DingTalkSendFile = {
      filename: uploadName(
        part.source_filename ?? "",
        images.length + files.length,
        fallbackFilename(part.media_type),
      ),
      bytes: part.bytes,
    };
    if (IMAGE_MEDIA.has(normalizeMediaType(part.media_type))) {
      images.push(file);
    } else {
      files.push(file);
    }
  }
  return { text: texts.join("\n").trim(), images, files };
}

function markdownWithImages(text: string, images: readonly DingTalkSendFile[]): string {
  const figures = images.map((image) => {
    const alt = image.filename.replace(/[[\]\r\n]/g, "").trim() || "image";
    return `![${alt}](./${image.filename})`;
  });
  return [text.trim(), ...figures].filter((line) => line.length > 0).join("\n\n");
}

function normalizeMediaType(mediaType: string): string {
  const value = mediaType.trim().toLowerCase();
  return value === "image/jpg" ? "image/jpeg" : value;
}

function fallbackFilename(mediaType: string): string {
  const type = normalizeMediaType(mediaType);
  if (type === "image/png") return "image.png";
  if (type === "image/jpeg") return "image.jpg";
  if (type === "image/gif") return "image.gif";
  if (type === "image/webp") return "image.webp";
  if (type === "application/pdf") return "attachment.pdf";
  return "attachment";
}

const MAX_UPLOAD_NAME = 120;

function uploadName(name: string, index: number, fallback: string): string {
  const prefix = `${index}-`;
  const ext = fileExtension(name) ?? fileExtension(fallback) ?? "";
  const stemSource = ext && name.toLowerCase().endsWith(ext)
    ? name.slice(0, name.length - ext.length)
    : name;
  let stem = safeStem(stemSource);
  if (!stem) {
    stem = safeStem(ext ? fallback.slice(0, fallback.length - ext.length) : fallback) || "file";
  }
  const room = MAX_UPLOAD_NAME - prefix.length - ext.length;
  if (room < 1) {
    return `${prefix}file`.slice(0, MAX_UPLOAD_NAME);
  }
  if (stem.length > room) {
    stem = stem.slice(0, room).replace(/-+$/g, "") || "file";
  }
  return `${prefix}${stem}${ext}`;
}

function fileExtension(name: string): string | undefined {
  const match = name.replace(/[/\\]/g, "").trim().toLowerCase().match(/(\.[a-z0-9]{1,8})$/);
  return match?.[1];
}

/** Markdown destinations end at a space or `)`. The written file uses this same name. */
function safeStem(value: string): string {
  return value
    .replace(/[/\\]/g, "")
    .replace(/^\.+/g, "")
    .replace(/[\u0000-\u001f]/g, "")
    .replace(/[\s()[\]<>]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "");
}
