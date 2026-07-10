import { chat_v1, google } from "googleapis";
import { getAuthorizedClient } from "./auth.js";

let cachedClient: chat_v1.Chat | null = null;

async function getChatClient(): Promise<chat_v1.Chat> {
  if (cachedClient) return cachedClient;
  const auth = await getAuthorizedClient();
  cachedClient = google.chat({ version: "v1", auth });
  return cachedClient;
}

export interface SpaceSummary {
  name: string; // e.g. "spaces/AAAA1234"
  displayName?: string | null;
  type?: string | null; // ROOM, DM, etc.
}

export async function listSpaces(params: { pageSize?: number; filter?: string } = {}): Promise<SpaceSummary[]> {
  const chat = await getChatClient();
  const spaces: SpaceSummary[] = [];
  let pageToken: string | undefined;

  do {
    const res = await chat.spaces.list({
      pageSize: params.pageSize ?? 100,
      pageToken,
      filter: params.filter,
    });
    for (const s of res.data.spaces ?? []) {
      spaces.push({ name: s.name ?? "", displayName: s.displayName, type: s.spaceType });
    }
    pageToken = res.data.nextPageToken ?? undefined;
  } while (pageToken);

  return spaces;
}

export interface ChatMessage {
  name: string;
  threadName?: string | null;
  sender?: string | null;
  createTime?: string | null;
  text?: string | null;
}

function toChatMessage(m: chat_v1.Schema$Message): ChatMessage {
  return {
    name: m.name ?? "",
    threadName: m.thread?.name,
    sender: m.sender?.displayName ?? m.sender?.name,
    createTime: m.createTime,
    text: m.text ?? m.formattedText ?? undefined,
  };
}

/**
 * Lists messages in a space, most recent last. Optionally restrict to a
 * single thread via `threadName` (e.g. "spaces/AAAA/threads/BBBB").
 */
export async function listMessages(params: {
  spaceName: string;
  pageSize?: number;
  maxMessages?: number;
  threadName?: string;
}): Promise<ChatMessage[]> {
  const chat = await getChatClient();
  const messages: ChatMessage[] = [];
  let pageToken: string | undefined;
  const maxMessages = params.maxMessages ?? 200;

  const filterParts: string[] = [];
  if (params.threadName) {
    filterParts.push(`thread.name = "${params.threadName}"`);
  }

  do {
    const res = await chat.spaces.messages.list({
      parent: params.spaceName,
      pageSize: params.pageSize ?? 100,
      pageToken,
      filter: filterParts.length ? filterParts.join(" AND ") : undefined,
      orderBy: "createTime asc",
    });
    for (const m of res.data.messages ?? []) {
      messages.push(toChatMessage(m));
      if (messages.length >= maxMessages) return messages;
    }
    pageToken = res.data.nextPageToken ?? undefined;
  } while (pageToken);

  return messages;
}

/** Convenience wrapper: fetch all messages belonging to a single thread. */
export async function getThread(params: {
  spaceName: string;
  threadName: string;
  maxMessages?: number;
}): Promise<ChatMessage[]> {
  return listMessages({
    spaceName: params.spaceName,
    threadName: params.threadName,
    maxMessages: params.maxMessages,
  });
}
