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

/** Fetches a single message by its resource name, e.g. "spaces/AAAA/messages/BBBB.BBBB". */
export async function getMessage(params: { messageName: string }): Promise<ChatMessage> {
  const chat = await getChatClient();
  const res = await chat.spaces.messages.get({ name: params.messageName });
  return toChatMessage(res.data);
}

/**
 * The Chat API's `filter` param only supports strict `>` / `<` on createTime
 * (no `>=`/`<=`), combined with a single `thread.name = ...` via `AND`.
 * See: https://developers.google.com/workspace/chat/api/reference/rest/v1/spaces.messages/list
 *
 * To make a boundary timestamp *inclusive*, nudge it 1ms outward before
 * building the strict inequality.
 */
function shiftIso(iso: string, deltaMs: number): string {
  return new Date(new Date(iso).getTime() + deltaMs).toISOString();
}

/**
 * Lists messages in a space, ordered oldest to newest. Supports narrowing by:
 * - `threadName`: restrict to one thread
 * - `startTime`/`endTime`: an inclusive createTime range (RFC-3339/ISO 8601 strings)
 * - `afterMessageName`/`beforeMessageName`: resource names of boundary messages
 *   (e.g. "spaces/AAAA/messages/BBBB.BBBB") — their own createTime is looked up
 *   first via `getMessage` and used as an inclusive start/end bound. This lets
 *   callers say "everything from message A to message B" without knowing
 *   timestamps up front. If both a message-based bound and an explicit
 *   startTime/endTime are given for the same side, the message-based bound wins.
 */
export async function listMessages(params: {
  spaceName: string;
  pageSize?: number;
  maxMessages?: number;
  threadName?: string;
  startTime?: string;
  endTime?: string;
  afterMessageName?: string;
  beforeMessageName?: string;
}): Promise<ChatMessage[]> {
  const chat = await getChatClient();
  const messages: ChatMessage[] = [];
  let pageToken: string | undefined;
  const maxMessages = params.maxMessages ?? 200;

  let startTime = params.startTime;
  let endTime = params.endTime;

  if (params.afterMessageName) {
    const boundary = await getMessage({ messageName: params.afterMessageName });
    if (!boundary.createTime) {
      throw new Error(`Could not resolve createTime for afterMessageName=${params.afterMessageName}`);
    }
    startTime = boundary.createTime;
  }
  if (params.beforeMessageName) {
    const boundary = await getMessage({ messageName: params.beforeMessageName });
    if (!boundary.createTime) {
      throw new Error(`Could not resolve createTime for beforeMessageName=${params.beforeMessageName}`);
    }
    endTime = boundary.createTime;
  }

  const filterParts: string[] = [];
  if (params.threadName) {
    filterParts.push(`thread.name = ${params.threadName}`);
  }
  if (startTime) {
    // -1ms so the boundary message itself (createTime == startTime) is included.
    filterParts.push(`createTime > "${shiftIso(startTime, -1)}"`);
  }
  if (endTime) {
    // +1ms so the boundary message itself (createTime == endTime) is included.
    filterParts.push(`createTime < "${shiftIso(endTime, 1)}"`);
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
  startTime?: string;
  endTime?: string;
  afterMessageName?: string;
  beforeMessageName?: string;
}): Promise<ChatMessage[]> {
  return listMessages({
    spaceName: params.spaceName,
    threadName: params.threadName,
    maxMessages: params.maxMessages,
    startTime: params.startTime,
    endTime: params.endTime,
    afterMessageName: params.afterMessageName,
    beforeMessageName: params.beforeMessageName,
  });
}
