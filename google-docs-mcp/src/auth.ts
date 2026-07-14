import { OAuth2Client, type Credentials } from "google-auth-library";
import { promises as fs } from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";

export const SCOPES = [
  "https://www.googleapis.com/auth/documents",
  "https://www.googleapis.com/auth/spreadsheets",
  "https://www.googleapis.com/auth/presentations",
  "https://www.googleapis.com/auth/drive",
];

const CONFIG_DIR = path.join(os.homedir(), ".config", "google-docs-mcp");
const TOKEN_PATH =
  process.env.GOOGLE_DOCS_MCP_TOKEN_PATH ?? path.join(CONFIG_DIR, "token.json");
const CLIENT_SECRET_PATH =
  process.env.GOOGLE_DOCS_MCP_CLIENT_SECRET_PATH ??
  path.join(CONFIG_DIR, "client_secret.json");
const REDIRECT_URI = "http://localhost:53683/";

interface ClientSecretSection {
  client_id: string;
  client_secret: string;
}

interface ClientSecretFile {
  installed?: ClientSecretSection;
  web?: ClientSecretSection;
}

async function loadClientSecret(): Promise<ClientSecretSection> {
  let raw: string;
  try {
    raw = await fs.readFile(CLIENT_SECRET_PATH, "utf8");
  } catch {
    throw new Error(
      `Missing OAuth client secret at ${CLIENT_SECRET_PATH}. Download a Desktop OAuth client JSON from Google Cloud Console and save it there.`
    );
  }

  let parsed: ClientSecretFile;
  try {
    parsed = JSON.parse(raw) as ClientSecretFile;
  } catch {
    throw new Error(`OAuth client secret at ${CLIENT_SECRET_PATH} is not valid JSON.`);
  }
  const section = parsed.installed ?? parsed.web;
  if (!section?.client_id || !section.client_secret) {
    throw new Error("client_secret.json must include an 'installed' or 'web' OAuth client.");
  }
  return section;
}

async function readToken(): Promise<Credentials | undefined> {
  try {
    return JSON.parse(await fs.readFile(TOKEN_PATH, "utf8")) as Credentials;
  } catch {
    return undefined;
  }
}

async function saveToken(tokens: Credentials): Promise<void> {
  await fs.mkdir(path.dirname(TOKEN_PATH), { recursive: true });
  await fs.writeFile(TOKEN_PATH, JSON.stringify(tokens, null, 2), {
    encoding: "utf8",
    mode: 0o600,
  });
}

export async function getAuthorizedClient(): Promise<OAuth2Client> {
  const secret = await loadClientSecret();
  const credentials = await readToken();
  if (!credentials) {
    throw new Error(`No cached credentials at ${TOKEN_PATH}. Run 'npm run auth' first.`);
  }

  const client = new OAuth2Client({
    clientId: secret.client_id,
    clientSecret: secret.client_secret,
    redirectUri: REDIRECT_URI,
  });
  client.setCredentials(credentials);
  client.on("tokens", (tokens: Credentials) => {
    void saveToken({ ...credentials, ...tokens }).catch((error: unknown) => {
      console.error("Unable to persist refreshed OAuth token:", error);
    });
  });
  return client;
}

export async function runInteractiveAuthFlow(): Promise<void> {
  const secret = await loadClientSecret();
  const client = new OAuth2Client({
    clientId: secret.client_id,
    clientSecret: secret.client_secret,
    redirectUri: REDIRECT_URI,
  });
  const authUrl = client.generateAuthUrl({
    access_type: "offline",
    prompt: "consent",
    scope: SCOPES,
  });
  console.log("\nOpen this URL in a browser and approve access:\n\n" + authUrl + "\n");

  const code = await new Promise<string>((resolve, reject) => {
    const server = http.createServer((request, response) => {
      const requestUrl = new URL(request.url ?? "/", REDIRECT_URI);
      const error = requestUrl.searchParams.get("error");
      const receivedCode = requestUrl.searchParams.get("code");
      if (error) {
        response.end(`Authorization failed: ${error}. You may close this tab.`);
        server.close();
        reject(new Error(error));
        return;
      }
      if (receivedCode) {
        response.end("Authorization successful. You may close this tab.");
        server.close();
        resolve(receivedCode);
        return;
      }
      response.statusCode = 400;
      response.end("Missing OAuth authorization code.");
    });
    server.once("error", reject);
    server.listen(53683, "127.0.0.1");
  });
  const { tokens } = await client.getToken(code);
  await saveToken(tokens);
  console.log(`Saved credentials to ${TOKEN_PATH}`);
}
