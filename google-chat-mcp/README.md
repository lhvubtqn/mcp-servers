# google-chat-mcp

Read-only MCP server for Google Chat. Exposes three tools so an LLM/agent can
read and summarize Google Chat spaces/threads on your behalf:

- `list_spaces` — list spaces/DMs visible to you
- `list_messages` — list messages in a space (optionally filtered to one thread)
- `get_thread` — fetch all messages in a single thread

It authenticates as **you** (OAuth2 user credentials, not a bot identity) with
read-only scopes only:

- `chat.spaces.readonly`
- `chat.messages.readonly`

No send/write scopes are requested — this server cannot post messages.

## Setup

### 1. Create a Google Cloud OAuth client

1. Go to https://console.cloud.google.com/ and create/select a project.
2. Enable the **Google Chat API** (APIs & Services > Library).
3. Configure the OAuth consent screen (External or Internal, depending on your
   Workspace — Internal is simpler if available for your org).
4. Add the scopes above to the consent screen.
5. Create an **OAuth client ID** of type **Desktop app**.
6. Download the JSON and save it to:
   ```
   ~/.config/google-chat-mcp/client_secret.json
   ```

> If your Workspace domain restricts third-party OAuth apps, you may need
> admin approval before this will work.

### 2. Install dependencies and build

```bash
cd ~/theiconic/mcp-servers/google-chat-mcp
npm install
npm run build
```

### 3. Authorize (one-time, interactive)

```bash
npm run auth
```

This prints a consent URL — open it in your browser, approve access, and the
resulting token is cached at `~/.config/google-chat-mcp/token.json` (refreshed
automatically afterwards).

### 4. Run the server

```bash
npm start
```

This starts an MCP server over stdio. Wire it into your MCP client config,
e.g.:

```json
{
  "mcpServers": {
    "google-chat": {
      "command": "node",
      "args": ["/Users/vle/theiconic/mcp-servers/google-chat-mcp/dist/index.js"]
    }
  }
}
```

## Example usage (once connected to an agent)

- "List my Google Chat spaces" → calls `list_spaces`
- "Summarize the #project-x thread in the Engineering space" →
  `list_spaces` (resolve space name) → `get_thread` (fetch messages) →
  agent summarizes the returned text itself.

## Notes

- Summarization itself is **not** a tool call — the MCP server only fetches
  raw message data. The connected LLM/agent produces the summary from that
  data.
- `spaces.messages.list` requires the space's resource name
  (`spaces/{id}`), not its display name, so resolve via `list_spaces` first
  if you don't already have the ID.
- **Gmail Chat URL shortcut (verified):** a Gmail Chat webapp URL such as
  `https://mail.google.com/mail/u/0/#chat/dm/uNdG_CAAAAE` or
  `https://mail.google.com/chat/u/0/#chat/space/AAAAxxxxx` encodes the Chat
  API space ID directly in the fragment after `dm/` or `space/`. It maps
  1:1 to the resource name `spaces/<that-id>` (e.g. `spaces/uNdG_CAAAAE`) —
  no `list_spaces` lookup is required, just pass it straight to
  `list_messages`/`get_thread` as `spaceName`. This is documented in the
  tool descriptions themselves so an agent doesn't need to guess.
- **chat.google.com room/message URL shortcut (verified):** a URL of the
  form `https://chat.google.com/room/<spaceId>/<threadId>/<messageId>?cls=10`
  (e.g. `https://chat.google.com/room/AAAAHa9lKmQ/mhE_OQKrSR8/mhE_OQKrSR8?cls=10`)
  decodes as `spaceName = 'spaces/<spaceId>'` and
  `messageName = 'spaces/<spaceId>/messages/<threadId>.<messageId>'` — the
  two path segments after the space ID become the dot-joined message ID
  suffix. When `threadId == messageId` (as in the example), it's the
  first/root message of its thread. Pass the derived `messageName` straight
  to `get_message` or as `afterMessageName`/`beforeMessageName` — no
  `list_spaces`/`list_messages` lookup is needed. Also documented in the
  tool descriptions.
- Rate limits and org policies (Workspace admin restrictions on OAuth apps)
  apply as normal.
