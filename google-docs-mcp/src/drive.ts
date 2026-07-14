import { google, type drive_v3 } from "googleapis";
import { getAuthorizedClient } from "./auth.js";

export const GOOGLE_DOC_MIME = "application/vnd.google-apps.document";
export const GOOGLE_SHEET_MIME = "application/vnd.google-apps.spreadsheet";
export const GOOGLE_SLIDE_MIME = "application/vnd.google-apps.presentation";

export type NativeFileType = "doc" | "sheet" | "slide";

export interface DriveFile {
  id: string;
  name: string;
  mimeType: string;
  webViewLink?: string;
}

export function nativeFileType(mimeType: string): NativeFileType | undefined {
  if (mimeType === GOOGLE_DOC_MIME) return "doc";
  if (mimeType === GOOGLE_SHEET_MIME) return "sheet";
  if (mimeType === GOOGLE_SLIDE_MIME) return "slide";
  return undefined;
}

export function resolveGoogleFileId(input: string): string {
  const value = input.trim();
  if (!value) throw new Error("A Google Drive URL or file ID is required.");
  if (/^[A-Za-z0-9_-]{10,}$/.test(value)) return value;

  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("Expected a Google Drive/Docs/Sheets/Slides URL or a valid file ID.");
  }
  if (!/(^|\.)google\.com$/i.test(url.hostname)) {
    throw new Error("Only google.com Drive, Docs, Sheets, and Slides URLs are accepted.");
  }

  const patterns = [
    /\/d\/([A-Za-z0-9_-]{10,})/,
    /\/folders\/([A-Za-z0-9_-]{10,})/,
    /\/file\/d\/([A-Za-z0-9_-]{10,})/,
  ];
  for (const pattern of patterns) {
    const match = url.pathname.match(pattern);
    if (match?.[1]) return match[1];
  }
  const queryId = url.searchParams.get("id");
  if (queryId && /^[A-Za-z0-9_-]{10,}$/.test(queryId)) return queryId;
  throw new Error("Could not find a Google Drive file ID in the supplied URL.");
}

export async function getDriveClient(): Promise<drive_v3.Drive> {
  return google.drive({ version: "v3", auth: await getAuthorizedClient() });
}

export async function getDriveFile(input: string): Promise<DriveFile> {
  const id = resolveGoogleFileId(input);
  const drive = await getDriveClient();
  const { data } = await drive.files.get({
    fileId: id,
    fields: "id,name,mimeType,webViewLink",
    supportsAllDrives: true,
  });
  if (!data.id || !data.name || !data.mimeType) {
    throw new Error(`Drive did not return complete metadata for file ${id}.`);
  }
  return {
    id: data.id,
    name: data.name,
    mimeType: data.mimeType,
    webViewLink: data.webViewLink ?? undefined,
  };
}

export function nativeUrl(type: NativeFileType, id: string): string {
  switch (type) {
    case "doc":
      return `https://docs.google.com/document/d/${id}/edit`;
    case "sheet":
      return `https://docs.google.com/spreadsheets/d/${id}/edit`;
    case "slide":
      return `https://docs.google.com/presentation/d/${id}/edit`;
  }
}

export function markdownEscape(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/\|/g, "\\|").replace(/\r?\n/g, "<br>");
}

export function countOccurrences(text: string, needle: string): number {
  if (!needle) throw new Error("Text to match must not be empty.");
  let count = 0;
  let start = 0;
  while (true) {
    const index = text.indexOf(needle, start);
    if (index === -1) return count;
    count += 1;
    start = index + needle.length;
  }
}
