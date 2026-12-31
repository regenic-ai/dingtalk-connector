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
  scope_id?: string;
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
    const scope = intent.target?.scope_id;
    if (scope !== undefined && scope !== (this.options.scope_id ?? this.options.conversation_id)) {
      throw new DingTalkCliError("Send target does not match the bound conversation");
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

/** macOS and Linux limit one path component to 255 bytes, not 255 characters. */
const MAX_UPLOAD_NAME_BYTES = 255;

const IMAGE_SUFFIXES = new Set([".jpg", ".jpeg", ".png", ".gif", ".webp", ".bmp"]);

const FILE_SUFFIXES = new Set([
  ".pdf", ".txt", ".md", ".csv", ".json", ".zip",
  ".jpg", ".jpeg", ".png", ".gif", ".webp", ".bmp",
]);

function uploadName(name: string, index: number, fallback: string): string {
  const prefix = `${index}-`;
  const ext = chooseExtension(name, fallback);
  let stem = safeStem(stemWithoutSuffix(name, ext));
  if (!stem) {
    stem = safeStem(stemWithoutSuffix(fallback, ext)) || "file";
  }
  const room = MAX_UPLOAD_NAME_BYTES - Buffer.byteLength(prefix) - Buffer.byteLength(ext);
  if (room < 1) {
    return trimToBytes(`${prefix}file`, MAX_UPLOAD_NAME_BYTES);
  }
  stem = trimToBytes(stem, room).replace(/-+$/u, "");
  if (!stem || Buffer.byteLength(stem) > room) {
    stem = trimToBytes("file", room) || "f";
  }
  return `${prefix}${stem}${ext}`;
}

/**
 * dws checks an image's suffix against its bytes. A trailing token such as
 * `.v2` or `.00` is not a suffix, so the media type's suffix is used instead.
 */
function chooseExtension(name: string, fallback: string): string {
  const fromName = trailingSuffix(name);
  const fromFallback = trailingSuffix(fallback);
  if (fromFallback && IMAGE_SUFFIXES.has(fromFallback)) {
    if (fromName && sameImageSuffix(fromName, fromFallback)) return fromName;
    return fromFallback;
  }
  if (fromName && FILE_SUFFIXES.has(fromName)) return fromName;
  return fromFallback ?? "";
}

function sameImageSuffix(actual: string, expected: string): boolean {
  if (actual === expected) return true;
  const jpeg = new Set([".jpg", ".jpeg"]);
  return jpeg.has(actual) && jpeg.has(expected);
}

function trailingSuffix(name: string): string | undefined {
  const match = name.replace(/[/\\]/g, "").trim().toLowerCase().match(/(\.[a-z0-9]{1,8})$/);
  return match?.[1];
}

function stemWithoutSuffix(name: string, ext: string): string {
  const suffix = trailingSuffix(name);
  if (!suffix || !name.toLowerCase().endsWith(suffix)) return name;
  if (suffix === ext || (IMAGE_SUFFIXES.has(suffix) && sameImageSuffix(suffix, ext))) {
    return name.slice(0, name.length - suffix.length);
  }
  if (FILE_SUFFIXES.has(suffix)) {
    return name.slice(0, name.length - suffix.length);
  }
  return name;
}

function trimToBytes(value: string, maxBytes: number): string {
  if (Buffer.byteLength(value) <= maxBytes) return value;
  let used = 0;
  let result = "";
  for (const char of value) {
    const size = Buffer.byteLength(char);
    if (used + size > maxBytes) break;
    result += char;
    used += size;
  }
  return result;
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
