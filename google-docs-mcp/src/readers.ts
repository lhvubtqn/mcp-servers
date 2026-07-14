import { google, type docs_v1, type sheets_v4, type slides_v1 } from "googleapis";
import { getAuthorizedClient } from "./auth.js";
import { markdownEscape, type NativeFileType } from "./drive.js";

export interface ReadOptions {
  detail?: "standard" | "full";
  sheetName?: string;
  range?: string;
  tabId?: string;
  includeImages?: "none" | "metadata" | "content";
}

export interface ReadImage {
  data: string;
  mimeType: string;
}

export interface ReadResult {
  text: string;
  images: ReadImage[];
}

interface DocumentImage {
  objectId: string;
  title?: string;
  description?: string;
  contentUri: string;
  width?: number;
  height?: number;
  unit?: string;
}

function textRunMarkdown(element: docs_v1.Schema$ParagraphElement): string {
  const run = element.textRun;
  if (!run?.content) return "";
  const text = run.content.replace(/\n$/, "");
  const url = run.textStyle?.link?.url;
  return url && text ? `[${text}](${url})` : text;
}

function paragraphMarkdown(paragraph: docs_v1.Schema$Paragraph): string {
  const text = (paragraph.elements ?? []).map(textRunMarkdown).join("").trimEnd();
  if (!text) return "";
  const style = paragraph.paragraphStyle?.namedStyleType;
  if (style?.startsWith("HEADING_")) {
    const level = Number(style.slice("HEADING_".length));
    return `${"#".repeat(Number.isInteger(level) ? level : 2)} ${text}`;
  }
  if (style === "TITLE") return `# ${text}`;
  if (style === "SUBTITLE") return `## ${text}`;
  return paragraph.bullet ? `- ${text}` : text;
}

function tableMarkdown(table: docs_v1.Schema$Table): string {
  const rows = (table.tableRows ?? []).map((row) =>
    (row.tableCells ?? []).map((cell) =>
      (cell.content ?? [])
        .map((item) => (item.paragraph ? paragraphMarkdown(item.paragraph) : ""))
        .filter(Boolean)
        .join(" ")
    )
  );
  if (!rows.length) return "";
  const width = Math.max(...rows.map((row) => row.length));
  const normalized = rows.map((row) =>
    Array.from({ length: width }, (_, index) => markdownEscape(row[index] ?? ""))
  );
  const header = normalized[0];
  const divider = header.map(() => "---");
  return [
    `| ${header.join(" | ")} |`,
    `| ${divider.join(" | ")} |`,
    ...normalized.slice(1).map((row) => `| ${row.join(" | ")} |`),
  ].join("\n");
}

export function documentPlainText(document: docs_v1.Schema$Document): string {
  const contentText = (content: docs_v1.Schema$StructuralElement[] | null | undefined): string =>
    (content ?? [])
      .map((item) => {
        if (item.paragraph) {
          return (item.paragraph.elements ?? []).map((element) => element.textRun?.content ?? "").join("");
        }
        if (item.table) {
          return (item.table.tableRows ?? [])
            .flatMap((row) => row.tableCells ?? [])
            .map((cell) => contentText(cell.content))
            .join("");
        }
        return item.tableOfContents ? contentText(item.tableOfContents.content) : "";
      })
      .join("");
  return [
    contentText(document.body?.content),
    ...Object.values(document.headers ?? {}).map((header) => contentText(header.content)),
    ...Object.values(document.footers ?? {}).map((footer) => contentText(footer.content)),
    ...Object.values(document.footnotes ?? {}).map((footnote) => contentText(footnote.content)),
  ].join("");
}

function flattenTabs(tabs: docs_v1.Schema$Tab[] | null | undefined): docs_v1.Schema$Tab[] {
  return (tabs ?? []).flatMap((tab) => [tab, ...flattenTabs(tab.childTabs)]);
}

function tabPlainText(tab: docs_v1.Schema$Tab): string {
  const documentTab = tab.documentTab;
  return documentPlainText({
    body: documentTab?.body,
    headers: documentTab?.headers,
    footers: documentTab?.footers,
    footnotes: documentTab?.footnotes,
  });
}

function tabMarkdown(tab: docs_v1.Schema$Tab): string {
  return (tab.documentTab?.body?.content ?? [])
    .map((item) => {
      if (item.paragraph) return paragraphMarkdown(item.paragraph);
      if (item.table) return tableMarkdown(item.table);
      return "";
    })
    .filter(Boolean)
    .join("\n\n");
}

export async function readDocument(
  id: string,
  detail: "standard" | "full",
  tabId?: string,
  includeImages: "none" | "metadata" | "content" = "none"
): Promise<ReadResult> {
  const docs = google.docs({ version: "v1", auth: await getAuthorizedClient() });
  const { data } = await docs.documents.get({ documentId: id, includeTabsContent: true });
  const title = data.title ? `# ${data.title}\n\n` : "";
  const tabs = flattenTabs(data.tabs);
  const selected = tabId ? tabs.filter((tab) => tab.tabProperties?.tabId === tabId) : tabs;
  if (tabId && !selected.length) throw new Error(`Document tab '${tabId}' was not found.`);
  if (!selected.length) throw new Error("Document did not return any readable tabs.");
  const content = selected
    .map((tab) => {
      const properties = tab.tabProperties;
      const heading = `## ${properties?.title ?? "Untitled tab"}`;
      return `${heading}\n\n${tabMarkdown(tab) || "_(empty)_"}`;
    })
    .join("\n\n---\n\n");
  const images = collectDocumentImages(selected);
  const imageMetadata = includeImages === "none" ? "" : imageMetadataMarkdown(images);
  if (detail === "standard") {
    return {
      text: `${title}${content}${imageMetadata}`,
      images: includeImages === "content" ? await downloadImages(images) : [],
    };
  }

  const links: string[] = [];
  for (const tab of selected) {
    for (const item of tab.documentTab?.body?.content ?? []) {
      for (const element of item.paragraph?.elements ?? []) {
        const url = element.textRun?.textStyle?.link?.url;
        if (url) links.push(url);
      }
    }
  }
  const metadata = {
    documentId: data.documentId,
    revisionId: data.revisionId,
    links: [...new Set(links)],
    tabs: tabs.map((tab) => ({
      tabId: tab.tabProperties?.tabId,
      title: tab.tabProperties?.title,
      parentTabId: tab.tabProperties?.parentTabId,
      index: tab.tabProperties?.index,
      nestingLevel: tab.tabProperties?.nestingLevel,
      namedRanges: Object.keys(tab.documentTab?.namedRanges ?? {}),
      textLength: tabPlainText(tab).length,
    })),
  };
  return {
    text: `${title}${content}${imageMetadata}\n\n---\n\n\`\`\`json\n${JSON.stringify(metadata, null, 2)}\n\`\`\``,
    images: includeImages === "content" ? await downloadImages(images) : [],
  };
}

function collectDocumentImages(tabs: docs_v1.Schema$Tab[]): DocumentImage[] {
  const imageFromObject = (
    objectId: string | null | undefined,
    embeddedObject: docs_v1.Schema$EmbeddedObject | null | undefined
  ): DocumentImage | undefined => {
    const imageProperties = embeddedObject?.imageProperties;
    if (!objectId || !imageProperties?.contentUri) return undefined;
    return {
      objectId,
      title: embeddedObject?.title ?? undefined,
      description: embeddedObject?.description ?? undefined,
      contentUri: imageProperties.contentUri,
      width: embeddedObject?.size?.width?.magnitude ?? undefined,
      height: embeddedObject?.size?.height?.magnitude ?? undefined,
      unit: embeddedObject?.size?.width?.unit ?? embeddedObject?.size?.height?.unit ?? undefined,
    };
  };
  const images = tabs.flatMap((tab) => {
    const documentTab = tab.documentTab;
    const inline = Object.values(documentTab?.inlineObjects ?? {}).flatMap((object) => {
      const image = imageFromObject(
        object.objectId,
        object.inlineObjectProperties?.embeddedObject
      );
      return image ? [image] : [];
    });
    const positioned = Object.values(documentTab?.positionedObjects ?? {}).flatMap((object) => {
      const image = imageFromObject(
        object.objectId,
        object.positionedObjectProperties?.embeddedObject
      );
      return image ? [image] : [];
    });
    return [...inline, ...positioned];
  });
  return [...new Map(images.map((image) => [image.objectId, image])).values()];
}

function imageMetadataMarkdown(images: DocumentImage[]): string {
  if (!images.length) return "\n\n## Images\n\n_(none)_";
  const lines = images.map((image) => {
    const altText = [image.title, image.description].filter(Boolean).join(" — ");
    const dimensions =
      image.width !== undefined && image.height !== undefined
        ? `; ${image.width} × ${image.height}${image.unit ? ` ${image.unit}` : ""}`
        : "";
    return `- Image \`${image.objectId}\`${altText ? `: ${altText}` : ""}${dimensions}`;
  });
  return `\n\n## Images\n\n${lines.join("\n")}`;
}

async function downloadImages(images: DocumentImage[]): Promise<ReadImage[]> {
  const auth = await getAuthorizedClient();
  const accessToken = await auth.getAccessToken();
  if (!accessToken.token) throw new Error("Unable to obtain an OAuth access token for document images.");
  const maximumImageBytes = 10 * 1024 * 1024;
  return Promise.all(
    images.map(async (image) => {
      const response = await fetch(image.contentUri, {
        headers: { Authorization: `Bearer ${accessToken.token}` },
      });
      if (!response.ok) throw new Error(`Unable to download document image '${image.objectId}': ${response.status} ${response.statusText}.`);
      const contentLength = Number(response.headers.get("content-length"));
      if (Number.isFinite(contentLength) && contentLength > maximumImageBytes) {
        throw new Error(`Document image '${image.objectId}' exceeds the 10 MiB limit.`);
      }
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (bytes.byteLength > maximumImageBytes) {
        throw new Error(`Document image '${image.objectId}' exceeds the 10 MiB limit.`);
      }
      const mimeType = response.headers.get("content-type")?.split(";", 1)[0]?.trim();
      if (!mimeType?.startsWith("image/")) {
        throw new Error(`Document image '${image.objectId}' returned unsupported MIME type '${mimeType ?? "unknown"}'.`);
      }
      return { data: Buffer.from(bytes).toString("base64"), mimeType };
    })
  );
}

function valuesToMarkdown(values: string[][], heading: string): string {
  const meaningful = values
    .map((row) => {
      let end = row.length;
      while (end > 0 && !row[end - 1]) end -= 1;
      return row.slice(0, end);
    })
    .filter((row) => row.some(Boolean));
  if (!meaningful.length) return `## ${heading}\n\n_(empty)_`;
  const width = Math.max(...meaningful.map((row) => row.length));
  const rows = meaningful.map((row) =>
    Array.from({ length: width }, (_, index) => markdownEscape(row[index] ?? ""))
  );
  return [
    `## ${heading}`,
    "",
    `| ${rows[0].join(" | ")} |`,
    `| ${rows[0].map(() => "---").join(" | ")} |`,
    ...rows.slice(1).map((row) => `| ${row.join(" | ")} |`),
  ].join("\n");
}

function quotedSheetRange(sheetName: string, range?: string): string {
  const escapedName = `'${sheetName.replace(/'/g, "''")}'`;
  return range ? `${escapedName}!${range}` : escapedName;
}

export async function readSpreadsheet(
  id: string,
  { detail, sheetName, range }: ReadOptions
): Promise<string> {
  const sheets = google.sheets({ version: "v4", auth: await getAuthorizedClient() });
  const metadata = await sheets.spreadsheets.get({
    spreadsheetId: id,
    fields: "spreadsheetId,properties.title,sheets.properties",
  });
  const allSheets = metadata.data.sheets ?? [];
  const selected = sheetName
    ? allSheets.filter((sheet) => sheet.properties?.title === sheetName)
    : allSheets;
  if (!selected.length) throw new Error(`Worksheet '${sheetName}' was not found.`);

  if (detail !== "full") {
    const ranges = selected.map((sheet) => quotedSheetRange(sheet.properties?.title ?? "", range));
    const response = await sheets.spreadsheets.values.batchGet({
      spreadsheetId: id,
      ranges,
      valueRenderOption: "FORMATTED_VALUE",
    });
    return (response.data.valueRanges ?? [])
      .map((valueRange, index) =>
        valuesToMarkdown(
          (valueRange.values ?? []).map((row) => row.map((value) => String(value))),
          selected[index]?.properties?.title ?? "Sheet"
        )
      )
      .join("\n\n");
  }

  const response = await sheets.spreadsheets.get({
    spreadsheetId: id,
    ranges: selected.map((sheet) => quotedSheetRange(sheet.properties?.title ?? "", range)),
    includeGridData: true,
    fields:
      "spreadsheetId,properties.title,sheets(properties(sheetId,title,index),data(startRow,startColumn,rowData(values(formattedValue,userEnteredValue,note,hyperlink,effectiveValue))))",
  });
  const rendered = (response.data.sheets ?? []).map((sheet) => {
    const rows = (sheet.data ?? []).flatMap((grid) =>
      (grid.rowData ?? []).map((row) =>
        (row.values ?? []).map((cell) => cell.formattedValue ?? "")
      )
    );
    const notes = (sheet.data ?? []).flatMap((grid) =>
      (grid.rowData ?? []).flatMap((row, rowOffset) =>
        (row.values ?? []).flatMap((cell, columnOffset) => {
          if (!cell.userEnteredValue?.formulaValue && !cell.note && !cell.hyperlink) return [];
          const rowNumber = (grid.startRow ?? 0) + rowOffset + 1;
          const columnNumber = (grid.startColumn ?? 0) + columnOffset;
          const column = String.fromCharCode(65 + columnNumber);
          return [
            {
              cell: `${column}${rowNumber}`,
              formula: cell.userEnteredValue?.formulaValue,
              note: cell.note,
              hyperlink: cell.hyperlink,
            },
          ];
        })
      )
    );
    return `${valuesToMarkdown(rows, sheet.properties?.title ?? "Sheet")}\n\n\`\`\`json\n${JSON.stringify(
      { sheetId: sheet.properties?.sheetId, metadata: notes },
      null,
      2
    )}\n\`\`\``;
  });
  return rendered.join("\n\n");
}

function shapeText(shape: slides_v1.Schema$Shape): string {
  return (shape.text?.textElements ?? [])
    .map((element) => {
      const content = element.textRun?.content ?? "";
      const link = element.textRun?.style?.link?.url;
      const text = content.replace(/\n$/, "");
      return link && text ? `[${text}](${link})` : text;
    })
    .join("");
}

function slideText(slide: slides_v1.Schema$Page): string {
  return (slide.pageElements ?? [])
    .map((element) => (element.shape ? shapeText(element.shape) : ""))
    .filter(Boolean)
    .join("\n");
}

export function presentationPlainText(presentation: slides_v1.Schema$Presentation): string {
  return (presentation.slides ?? []).map(slideText).join("\n");
}

function notesText(slide: slides_v1.Schema$Page): string {
  const notesPage = slide.slideProperties?.notesPage;
  return (notesPage?.pageElements ?? [])
    .filter((element: slides_v1.Schema$PageElement) => element.objectId === notesPage?.notesProperties?.speakerNotesObjectId)
    .map((element) => (element.shape ? shapeText(element.shape) : ""))
    .join("");
}

export async function readPresentation(id: string, detail: "standard" | "full"): Promise<string> {
  const slides = google.slides({ version: "v1", auth: await getAuthorizedClient() });
  const { data } = await slides.presentations.get({ presentationId: id });
  const title = data.title ? `# ${data.title}\n\n` : "";
  const output = (data.slides ?? []).map((slide, index) => {
    const titleElement = (slide.pageElements ?? []).find((element) => {
      const type = element.shape?.placeholder?.type;
      return type === "TITLE" || type === "CENTERED_TITLE";
    });
    const heading = titleElement?.shape ? shapeText(titleElement.shape) : `Slide ${index + 1}`;
    const body = slideText(slide);
    const notes = notesText(slide);
    const metadata =
      detail === "full"
        ? `\n\n\`\`\`json\n${JSON.stringify(
            {
              objectId: slide.objectId,
              pageType: slide.pageType,
              speakerNotesObjectId: slide.slideProperties?.notesPage?.notesProperties?.speakerNotesObjectId,
            },
            null,
            2
          )}\n\`\`\``
        : "";
    return `## ${index + 1}. ${heading}\n\n${body || "_(no text)_"}${
      notes ? `\n\n> Speaker notes: ${notes}` : ""
    }${metadata}`;
  });
  return title + output.join("\n\n---\n\n");
}

export async function readNativeFile(
  type: NativeFileType,
  id: string,
  options: ReadOptions
): Promise<ReadResult> {
  const detail = options.detail ?? "standard";
  switch (type) {
    case "doc":
      return readDocument(id, detail, options.tabId, options.includeImages);
    case "sheet":
      return { text: await readSpreadsheet(id, options), images: [] };
    case "slide":
      return { text: await readPresentation(id, detail), images: [] };
  }
}
