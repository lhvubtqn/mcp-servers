#!/usr/bin/env node
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { listSpaces, listMessages, getThread, getMessage } from "./chatClient.js";

const server = new Server(
  { name: "google-chat-mcp", version: "0.2.0" },
  { capabilities: { tools: {} } }
);

const GMAIL_URL_TIP =
  "TIP: a Gmail Chat webapp URL like https://mail.google.com/mail/u/0/#chat/dm/uNdG_CAAAAE or " +
  "https://mail.google.com/chat/u/0/#chat/space/AAAAxxxxx encodes the Chat API space ID directly in the " +
  "URL fragment after 'dm/' or 'space/' — it maps 1:1 to the resource name 'spaces/<that-id>' " +
  "(e.g. 'spaces/uNdG_CAAAAE'). No list_spaces lookup is needed if you already have that URL.";

const CHAT_ROOM_URL_TIP =
  "TIP: a chat.google.com room/message URL of the form " +
  "https://chat.google.com/room/<spaceId>/<threadId>/<messageId>?cls=10 (e.g. " +
  "https://chat.google.com/room/AAAAHa9lKmQ/mhE_OQKrSR8/mhE_OQKrSR8?cls=10) decodes directly, verified " +
  "against the live API, as: spaceName = 'spaces/<spaceId>' and messageName = " +
  "'spaces/<spaceId>/messages/<threadId>.<messageId>' (the two path segments after the space ID become the " +
  "dot-joined message ID suffix — when they're identical, as in the example, the message is the first/root " +
  "message of its thread). No list_spaces/list_messages lookup is needed if you already have this URL; " +
  "pass the derived messageName straight to get_message or as afterMessageName/beforeMessageName.";

const ListSpacesInput = z.object({
  filter: z
    .string()
    .optional()
    .describe(
      'Optional Chat API filter, e.g. spaceType = "SPACE" or spaceType = "DIRECT_MESSAGE". ' +
        "Substring search on displayName is not supported server-side; fetch and filter client-side instead."
    ),
  pageSize: z.number().int().min(1).max(1000).optional(),
});

const TimeAndBoundaryFields = {
  startTime: z
    .string()
    .optional()
    .describe(
      "Inclusive lower bound on message createTime, as an RFC-3339/ISO 8601 timestamp " +
        '(e.g. "2026-07-01T00:00:00Z"). Use together with endTime to summarize a time window.'
    ),
  endTime: z
    .string()
    .optional()
    .describe(
      "Inclusive upper bound on message createTime, as an RFC-3339/ISO 8601 timestamp " +
        '(e.g. "2026-07-10T00:00:00Z").'
    ),
  afterMessageName: z
    .string()
    .optional()
    .describe(
      "Resource name of a boundary message, e.g. 'spaces/AAAA1234/messages/BBBB.BBBB'. Its createTime is " +
        "looked up automatically and used as an inclusive start bound — use this to say 'summarize from this " +
        "message onward' without knowing its timestamp. Overrides startTime if both are given. " +
        CHAT_ROOM_URL_TIP
    ),
  beforeMessageName: z
    .string()
    .optional()
    .describe(
      "Resource name of a boundary message, e.g. 'spaces/AAAA1234/messages/CCCC.CCCC'. Its createTime is " +
        "looked up automatically and used as an inclusive end bound — use this to say 'summarize up to this " +
        "message' without knowing its timestamp. Overrides endTime if both are given. Combine with " +
        "afterMessageName to summarize everything between two specific messages. " +
        CHAT_ROOM_URL_TIP
    ),
};

const ListMessagesInput = z.object({
  spaceName: z.string().describe('Space resource name, e.g. "spaces/AAAA1234". ' + GMAIL_URL_TIP),
  threadName: z
    .string()
    .optional()
    .describe('Restrict to one thread, e.g. "spaces/AAAA1234/threads/BBBB5678"'),
  maxMessages: z.number().int().min(1).max(2000).optional(),
  ...TimeAndBoundaryFields,
});

const GetThreadInput = z.object({
  spaceName: z.string().describe('Space resource name, e.g. "spaces/AAAA1234". ' + GMAIL_URL_TIP),
  threadName: z.string().describe('Thread resource name, e.g. "spaces/AAAA1234/threads/BBBB5678"'),
  maxMessages: z.number().int().min(1).max(2000).optional(),
  ...TimeAndBoundaryFields,
});

const GetMessageInput = z.object({
  messageName: z
    .string()
    .describe(
      "Full message resource name, e.g. 'spaces/AAAA1234/messages/BBBB.BBBB'. Use this to resolve a " +
        "single message's createTime/sender/text — most commonly as a first step before calling " +
        "list_messages/get_thread with startTime/endTime derived from it, though passing " +
        "afterMessageName/beforeMessageName directly to those tools does this resolution automatically. " +
        CHAT_ROOM_URL_TIP
    ),
});

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: "list_spaces",
      description:
        "List Google Chat spaces (rooms and DMs) visible to the authenticated user. Use this to find a space's " +
        "resource name before listing messages. " +
        GMAIL_URL_TIP +
        " Use list_spaces only when you don't already have the ID from a URL.",
      inputSchema: {
        type: "object",
        properties: {
          filter: { type: "string" },
          pageSize: { type: "number" },
        },
      },
    },
    {
      name: "list_messages",
      description:
        "List messages in a Google Chat space, ordered oldest to newest. Use this to fetch conversation content " +
        "for summarization. Supports narrowing the result set in three mutually-combinable ways:\n" +
        "1. threadName — restrict to a single thread.\n" +
        "2. startTime/endTime — an inclusive createTime range (RFC-3339 timestamps), e.g. " +
        "'summarize messages from 2026-07-01T00:00:00Z to 2026-07-10T00:00:00Z'.\n" +
        "3. afterMessageName/beforeMessageName — resource names of boundary messages (e.g. copied from a " +
        "prior list_messages/get_thread result, or resolved via get_message). Their timestamps are looked " +
        "up automatically and used as inclusive bounds, so you can say 'summarize everything from message A " +
        "to message B' without knowing timestamps up front.\n" +
        GMAIL_URL_TIP +
        " " +
        CHAT_ROOM_URL_TIP,
      inputSchema: {
        type: "object",
        properties: {
          spaceName: { type: "string" },
          threadName: { type: "string" },
          maxMessages: { type: "number" },
          startTime: { type: "string" },
          endTime: { type: "string" },
          afterMessageName: { type: "string" },
          beforeMessageName: { type: "string" },
        },
        required: ["spaceName"],
      },
    },
    {
      name: "get_thread",
      description:
        "Fetch all messages belonging to a single Google Chat thread within a space, ordered oldest to newest. " +
        "Ideal for summarizing one conversation thread. Also accepts startTime/endTime or " +
        "afterMessageName/beforeMessageName (same semantics as list_messages) to narrow to a portion of a long thread. " +
        GMAIL_URL_TIP +
        " " +
        CHAT_ROOM_URL_TIP,
      inputSchema: {
        type: "object",
        properties: {
          spaceName: { type: "string" },
          threadName: { type: "string" },
          maxMessages: { type: "number" },
          startTime: { type: "string" },
          endTime: { type: "string" },
          afterMessageName: { type: "string" },
          beforeMessageName: { type: "string" },
        },
        required: ["spaceName", "threadName"],
      },
    },
    {
      name: "get_message",
      description:
        "Fetch a single Google Chat message by its resource name and return its sender, createTime, and text. " +
        "Useful for resolving what a message URL/ID actually says, or for manually inspecting a boundary " +
        "message's timestamp (though list_messages/get_thread can do this resolution for you automatically " +
        "via their afterMessageName/beforeMessageName params). " +
        CHAT_ROOM_URL_TIP,
      inputSchema: {
        type: "object",
        properties: {
          messageName: { type: "string" },
        },
        required: ["messageName"],
      },
    },
  ],
}));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args } = request.params;

  try {
    if (name === "list_spaces") {
      const input = ListSpacesInput.parse(args ?? {});
      const spaces = await listSpaces(input);
      return { content: [{ type: "text", text: JSON.stringify(spaces, null, 2) }] };
    }

    if (name === "list_messages") {
      const input = ListMessagesInput.parse(args ?? {});
      const messages = await listMessages(input);
      return { content: [{ type: "text", text: JSON.stringify(messages, null, 2) }] };
    }

    if (name === "get_thread") {
      const input = GetThreadInput.parse(args ?? {});
      const messages = await getThread(input);
      return { content: [{ type: "text", text: JSON.stringify(messages, null, 2) }] };
    }

    if (name === "get_message") {
      const input = GetMessageInput.parse(args ?? {});
      const message = await getMessage(input);
      return { content: [{ type: "text", text: JSON.stringify(message, null, 2) }] };
    }

    return {
      isError: true,
      content: [{ type: "text", text: `Unknown tool: ${name}` }],
    };
  } catch (err: any) {
    return {
      isError: true,
      content: [{ type: "text", text: `Error calling ${name}: ${err?.message ?? String(err)}` }],
    };
  }
});

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  console.error("Fatal error starting google-chat-mcp:", err);
  process.exit(1);
});
