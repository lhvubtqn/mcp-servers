import { OAuth2Client } from "google-auth-library";
import { promises as fs } from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import * as http from "node:http";

// Read-only scopes: enough to list spaces and read messages/threads as the
// authenticated user. No write/send scopes are requested on purpose.
export const SCOPES = [
  "https://www.googleapis.com/auth/chat.spaces.readonly",
  "https://www.googleapis.com/auth/chat.messages.readonly",
];

const CONFIG_DIR = path.join(os.homedir(), ".config", "google-chat-mcp");
const TOKEN_PATH =
  process.env.GOOGLE_CHAT_MCP_TOKEN_PATH ?? path.join(CONFIG_DIR, "token.json");
const CLIENT_SECRET_PATH =
  process.env.GOOGLE_CHAT_MCP_CLIENT_SECRET_PATH ??
  path.join(CONFIG_DIR, "client_secret.json");

interface ClientSecretFile {
  installed?: { client_id: string; client_secret: string; redirect_uris?: string[] };
  web?: { client_id: string; client_secret: string; redirect_uris?: string[] };
}

async function loadClientSecret(): Promise<{ clientId: string; clientSecret: string }> {
  const raw = await fs.readFile(CLIENT_SECRET_PATH, "utf8").catch(() => {
    throw new Error(
      `Missing OAuth client secret file at ${CLIENT_SECRET_PATH}.\n` +
        "Download it from Google Cloud Console > APIs & Services > Credentials " +
        "(OAuth client ID, type 'Desktop app') and save it there."
    );
  });
  const parsed: ClientSecretFile = JSON.parse(raw);
  const section = parsed.installed ?? parsed.web;
  if (!section) throw new Error("client_secret.json missing 'installed' or 'web' section");
  return { clientId: section.client_id, clientSecret: section.client_secret };
}

async function loadCachedToken(): Promise<any | null> {
  try {
    const raw = await fs.readFile(TOKEN_PATH, "utf8");
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

async function saveToken(tokens: any): Promise<void> {
  await fs.mkdir(path.dirname(TOKEN_PATH), { recursive: true });
  await fs.writeFile(TOKEN_PATH, JSON.stringify(tokens, null, 2), { mode: 0o600 });
}

/**
 * Returns an authenticated OAuth2Client, refreshing/persisting tokens as needed.
 * Throws if no cached token exists — run `npm run auth` once first to complete
 * the interactive consent flow.
 */
export async function getAuthorizedClient(): Promise<OAuth2Client> {
  const { clientId, clientSecret } = await loadClientSecret();
  const client = new OAuth2Client({ clientId, clientSecret, redirectUri: "http://localhost:53682/" });

  const cached = await loadCachedToken();
  if (!cached) {
    throw new Error(
      `No cached credentials found at ${TOKEN_PATH}.\nRun 'npm run auth' first to authorize this app.`
    );
  }
  client.setCredentials(cached);

  client.on("tokens", async (tokens) => {
    const merged = { ...cached, ...tokens };
    await saveToken(merged);
  });

  return client;
}

/**
 * Interactive one-time authorization flow: opens a local loopback HTTP server,
 * prints a consent URL for the user to open in a browser, then exchanges the
 * returned code for tokens and caches them to disk.
 */
export async function runInteractiveAuthFlow(): Promise<void> {
  const { clientId, clientSecret } = await loadClientSecret();
  const redirectUri = "http://localhost:53682/";
  const client = new OAuth2Client({ clientId, clientSecret, redirectUri });

  const authUrl = client.generateAuthUrl({
    access_type: "offline",
    prompt: "consent",
    scope: SCOPES,
  });

  console.log("\nOpen this URL in your browser and approve access:\n");
  console.log(authUrl + "\n");

  // Also try to copy it to the clipboard (macOS) so long URLs don't get
  // truncated by terminal copy-paste/line-wrapping.
  try {
    const { spawn } = await import("node:child_process");
    const pbcopy = spawn("pbcopy");
    pbcopy.stdin.write(authUrl);
    pbcopy.stdin.end();
    console.log("(Also copied to clipboard via pbcopy)\n");
  } catch {
    // ignore if pbcopy isn't available
  }

  const code = await new Promise<string>((resolve, reject) => {
    const server = http.createServer((req, res) => {
      if (!req.url) return;
      const url = new URL(req.url, redirectUri);
      const code = url.searchParams.get("code");
      const err = url.searchParams.get("error");
      if (err) {
        res.end(`Authorization failed: ${err}. You can close this tab.`);
        server.close();
        reject(new Error(err));
        return;
      }
      if (code) {
        res.end("Authorization successful. You can close this tab and return to the terminal.");
        server.close();
        resolve(code);
      }
    });
    server.listen(53682);
  });

  const { tokens } = await client.getToken(code);
  await saveToken(tokens);
  console.log(`\nSaved credentials to ${TOKEN_PATH}`);
}
