#!/usr/bin/env node
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { listSpaces, listMessages, getThread } from "./chatClient.js";

const server = new Server(
  { name: "google-chat-mcp", version: "0.1.0" },
  { capabilities: { tools: {} } }
);

const ListSpacesInput = z.object({
  filter: z
    .string()
    .optional()
    .describe(
      'Optional Chat API filter, e.g. spaceType = "SPACE" or displayName like a substring search performed client-side is not supported by the API directly.'
    ),
  pageSize: z.number().int().min(1).max(1000).optional(),
});

const ListMessagesInput = z.object({
  spaceName: z.string().describe('Space resource name, e.g. "spaces/AAAA1234"'),
  threadName: z
    .string()
    .optional()
    .describe('Restrict to one thread, e.g. "spaces/AAAA1234/threads/BBBB5678"'),
  maxMessages: z.number().int().min(1).max(2000).optional(),
});

const GetThreadInput = z.object({
  spaceName: z.string().describe('Space resource name, e.g. "spaces/AAAA1234"'),
  threadName: z.string().describe('Thread resource name, e.g. "spaces/AAAA1234/threads/BBBB5678"'),
  maxMessages: z.number().int().min(1).max(2000).optional(),
});

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: "list_spaces",
      description:
        "List Google Chat spaces (rooms and DMs) visible to the authenticated user. Use this to find a space's resource name before listing messages. " +
        "TIP: a Gmail Chat webapp URL like https://mail.google.com/mail/u/0/#chat/dm/uNdG_CAAAAE " +
        "or https://mail.google.com/chat/u/0/#chat/space/AAAAxxxxx encodes the Chat API space ID directly " +
        "in the URL fragment after 'dm/' or 'space/' — it maps 1:1 to the resource name 'spaces/<that-id>' " +
        "(e.g. 'spaces/uNdG_CAAAAE'). No separate lookup is needed; you can pass that ID straight to " +
        "list_messages/get_thread as spaceName. Use list_spaces only when you don't already have the ID from a URL.",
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
        "List messages in a Google Chat space, ordered oldest to newest. Optionally restrict to a single thread. Use this to fetch conversation content for summarization. " +
        "spaceName accepts 'spaces/<id>' where <id> is exactly the fragment found in a Gmail Chat URL after 'dm/' or 'space/' " +
        "(e.g. URL '.../#chat/dm/uNdG_CAAAAE' -> spaceName 'spaces/uNdG_CAAAAE') — no need to call list_spaces first if you already have that URL.",
      inputSchema: {
        type: "object",
        properties: {
          spaceName: { type: "string" },
          threadName: { type: "string" },
          maxMessages: { type: "number" },
        },
        required: ["spaceName"],
      },
    },
    {
      name: "get_thread",
      description:
        "Fetch all messages belonging to a single Google Chat thread within a space, ordered oldest to newest. Ideal for summarizing one conversation thread. " +
        "spaceName accepts 'spaces/<id>' where <id> is exactly the fragment found in a Gmail Chat URL after 'dm/' or 'space/'.",
      inputSchema: {
        type: "object",
        properties: {
          spaceName: { type: "string" },
          threadName: { type: "string" },
          maxMessages: { type: "number" },
        },
        required: ["spaceName", "threadName"],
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
