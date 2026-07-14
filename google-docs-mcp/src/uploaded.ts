import mammoth from "mammoth";
import ExcelJS from "exceljs";
import { Readable } from "node:stream";
import { getDriveClient, markdownEscape } from "./drive.js";

function tableMarkdown(rows: string[][], name: string): string {
  const nonempty = rows.filter((row) => row.some((cell) => cell.length > 0));
  if (!nonempty.length) return `## ${name}\n\n_(empty)_`;
  const width = Math.max(...nonempty.map((row) => row.length));
  const normalized = nonempty.map((row) =>
    Array.from({ length: width }, (_, index) => markdownEscape(row[index] ?? ""))
  );
  return [
    `## ${name}`,
    "",
    `| ${normalized[0].join(" | ")} |`,
    `| ${normalized[0].map(() => "---").join(" | ")} |`,
    ...normalized.slice(1).map((row) => `| ${row.join(" | ")} |`),
  ].join("\n");
}

async function extractPdf(buffer: Buffer): Promise<string> {
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const document = await pdfjs.getDocument({ data: new Uint8Array(buffer) }).promise;
  const pages: string[] = [];
  for (let pageNumber = 1; pageNumber <= document.numPages; pageNumber += 1) {
    const page = await document.getPage(pageNumber);
    const text = await page.getTextContent();
    const items = text.items
      .map((item) => ("str" in item ? item.str : ""))
      .filter(Boolean)
      .join(" ");
    pages.push(`## Page ${pageNumber}\n\n${items || "_(no extractable text)_"}`);
  }
  return pages.join("\n\n");
}

function worksheetRows(worksheet: ExcelJS.Worksheet): string[][] {
  const rows: string[][] = [];
  worksheet.eachRow({ includeEmpty: false }, (row) => {
    const values: string[] = [];
    for (let column = 1; column <= worksheet.actualColumnCount; column += 1) {
      values.push(row.getCell(column).text);
    }
    rows.push(values);
  });
  return rows;
}

async function extractWorkbook(buffer: Buffer): Promise<string> {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(buffer as unknown as ArrayBuffer);
  return workbook.worksheets
    .map((worksheet) => tableMarkdown(worksheetRows(worksheet), worksheet.name))
    .join("\n\n");
}

async function extractCsv(buffer: Buffer, name: string): Promise<string> {
  const workbook = new ExcelJS.Workbook();
  const worksheet = await workbook.csv.read(Readable.from([buffer]));
  return worksheet ? tableMarkdown(worksheetRows(worksheet), name) : "_(CSV is empty)_";
}

function extractRtf(text: string): string {
  return text
    .replace(/\\par[d]?/g, "\n")
    .replace(/\\'[0-9a-fA-F]{2}/g, "")
    .replace(/\\[a-zA-Z]+-?\d* ?/g, "")
    .replace(/[{}]/g, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export async function readUploadedFile(
  id: string,
  name: string,
  mimeType: string
): Promise<string> {
  const drive = await getDriveClient();
  const response = await drive.files.get(
    { fileId: id, alt: "media", supportsAllDrives: true },
    { responseType: "arraybuffer" }
  );
  const buffer = Buffer.from(response.data as unknown as ArrayBuffer);
  const extension = name.split(".").pop()?.toLowerCase() ?? "";

  if (
    mimeType ===
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document" ||
    extension === "docx"
  ) {
    const result = await mammoth.extractRawText({ buffer });
    return result.value.trim() || "_(DOCX has no extractable text)_";
  }
  if (mimeType === "application/pdf" || extension === "pdf") return extractPdf(buffer);
  if (
    mimeType ===
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" ||
    extension === "xlsx"
  ) {
    return extractWorkbook(buffer);
  }
  if (mimeType === "text/csv" || extension === "csv") {
    return extractCsv(buffer, name);
  }
  if (mimeType === "application/rtf" || mimeType === "text/rtf" || extension === "rtf") {
    return extractRtf(buffer.toString("utf8")) || "_(RTF has no extractable text)_";
  }
  if (mimeType.startsWith("text/") || ["txt", "md", "log"].includes(extension)) {
    return buffer.toString("utf8");
  }
  throw new Error(
    `Unsupported uploaded file type '${mimeType}' (${name}). This server never returns binary or base64 data.`
  );
}
