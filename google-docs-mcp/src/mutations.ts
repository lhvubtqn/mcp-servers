import { randomUUID } from "node:crypto";
import { google, type docs_v1, type sheets_v4, type slides_v1 } from "googleapis";
import { getAuthorizedClient } from "./auth.js";
import {
  countOccurrences,
  getDriveClient,
  GOOGLE_DOC_MIME,
  GOOGLE_SHEET_MIME,
  GOOGLE_SLIDE_MIME,
  nativeUrl,
  type NativeFileType,
} from "./drive.js";
import { documentPlainText, presentationPlainText } from "./readers.js";

export type CellValue = string | number | boolean | null;

export interface DocumentInitialContent {
  text?: string;
  tabs?: Array<{ title: string; text?: string }>;
}

export interface SheetInitialContent {
  sheets?: Array<{ name: string; values?: CellValue[][] }>;
}

export interface SlideInitialContent {
  slides?: Array<{ title?: string; body?: string; speaker_notes?: string }>;
}

export type InitialContent = DocumentInitialContent | SheetInitialContent | SlideInitialContent;

export interface CreateInput {
  fileType: NativeFileType;
  name: string;
  parentFolderId?: string;
  initialContent?: InitialContent;
}

export type DocumentOperation =
  | { type: "replace_text"; find: string; replace: string; expected_match_count: number; tab_id?: string }
  | { type: "replace_all_text"; find: string; replace: string; tab_id?: string }
  | { type: "insert_text"; index: number; text: string; tab_id?: string }
  | { type: "append_text"; text: string; tab_id?: string }
  | { type: "create_tab"; title: string; parent_tab_id?: string; index?: number; text?: string }
  | { type: "rename_tab"; tab_id: string; title: string }
  | { type: "delete_tab"; tab_id: string };

export type SheetOperation =
  | { type: "write_range"; range: string; values: CellValue[][]; input_option?: "RAW" | "USER_ENTERED" }
  | { type: "append_rows"; range: string; values: CellValue[][]; input_option?: "RAW" | "USER_ENTERED" }
  | { type: "clear_range"; range: string }
  | { type: "add_sheet"; name: string }
  | { type: "rename_sheet"; sheet_name: string; new_name: string };

export type SlideOperation =
  | { type: "append_slide"; title?: string; body?: string; speaker_notes?: string }
  | {
      type: "replace_text";
      find: string;
      replace: string;
      expected_match_count: number;
      slide_id?: string;
    }
  | { type: "update_speaker_notes"; slide_id: string; text: string }
  | { type: "delete_slide"; slide_id: string }
  | { type: "reorder_slide"; slide_ids: string[]; insertion_index: number };

function apiClients() {
  return getAuthorizedClient().then((auth) => ({
    docs: google.docs({ version: "v1", auth }),
    sheets: google.sheets({ version: "v4", auth }),
    slides: google.slides({ version: "v1", auth }),
  }));
}

function nativeMime(type: NativeFileType): string {
  if (type === "doc") return GOOGLE_DOC_MIME;
  if (type === "sheet") return GOOGLE_SHEET_MIME;
  return GOOGLE_SLIDE_MIME;
}

function stringValues(values: CellValue[][]): Array<Array<string | number | boolean | null>> {
  return values;
}

export async function createNativeFile(input: CreateInput): Promise<{
  id: string;
  url: string;
  name: string;
  mimeType: string;
}> {
  const drive = await getDriveClient();
  const created = await drive.files.create({
    requestBody: {
      name: input.name,
      mimeType: nativeMime(input.fileType),
      ...(input.parentFolderId ? { parents: [input.parentFolderId] } : {}),
    },
    fields: "id,name,mimeType",
    supportsAllDrives: true,
  });
  const id = created.data.id;
  const name = created.data.name;
  const mimeType = created.data.mimeType;
  if (!id || !name || !mimeType) throw new Error("Drive did not return complete metadata for the created file.");

  if (input.fileType === "doc") {
    const content = input.initialContent as DocumentInitialContent | undefined;
    if (content?.text) await updateDocument(id, [{ type: "append_text", text: content.text }]);
    for (const tab of content?.tabs ?? []) {
      await updateDocument(id, [{ type: "create_tab", title: tab.title, text: tab.text }]);
    }
  } else if (input.fileType === "sheet") {
    const content = input.initialContent as SheetInitialContent | undefined;
    if (content?.sheets?.length) await initialiseSpreadsheet(id, content.sheets);
  } else {
    const content = input.initialContent as SlideInitialContent | undefined;
    if (content?.slides?.length) {
      const { slides } = await apiClients();
      const before = await slides.presentations.get({ presentationId: id });
      const initiallyEmptySlideIds = (before.data.slides ?? [])
        .filter(isEmptySlide)
        .flatMap((slide) => (slide.objectId ? [slide.objectId] : []));
      for (const slide of content.slides) await appendSlide(id, slide);
      if (initiallyEmptySlideIds.length) {
        await slides.presentations.batchUpdate({
          presentationId: id,
          requestBody: {
            requests: initiallyEmptySlideIds.map((objectId) => ({
              deleteObject: { objectId },
            })),
          },
        });
      }
    }
  }
  return { id, url: nativeUrl(input.fileType, id), name, mimeType };
}

async function updateDocument(id: string, operations: DocumentOperation[]): Promise<number> {
  const { docs } = await apiClients();
  for (const operation of operations) {
    if (operation.type === "create_tab") {
      const response = await docs.documents.batchUpdate({
        documentId: id,
        requestBody: {
          requests: [{
            addDocumentTab: {
              tabProperties: {
                title: operation.title,
                parentTabId: operation.parent_tab_id,
                index: operation.index,
              },
            },
          }],
        },
      });
      const tabId = response.data.replies?.[0]?.addDocumentTab?.tabProperties?.tabId;
      if (!tabId) throw new Error("Docs API did not return the ID of the created tab.");
      if (operation.text) {
        await docs.documents.batchUpdate({
          documentId: id,
          requestBody: { requests: [{ insertText: { location: { index: 1, tabId }, text: operation.text } }] },
        });
      }
      continue;
    }
    if (operation.type === "rename_tab") {
      await docs.documents.batchUpdate({
        documentId: id,
        requestBody: {
          requests: [{
            updateDocumentTabProperties: {
              tabProperties: { tabId: operation.tab_id, title: operation.title },
              fields: "title",
            },
          }],
        },
      });
      continue;
    }
    if (operation.type === "delete_tab") {
      await docs.documents.batchUpdate({
        documentId: id,
        requestBody: { requests: [{ deleteTab: { tabId: operation.tab_id } }] },
      });
      continue;
    }
    const document = await docs.documents.get({ documentId: id, includeTabsContent: true });
    const tabs = flattenDocumentTabs(document.data.tabs);
    const targetTab = operation.tab_id
      ? tabs.find((tab) => tab.tabProperties?.tabId === operation.tab_id)
      : tabs[0];
    if (!targetTab?.tabProperties?.tabId) {
      throw new Error(operation.tab_id ? `Document tab '${operation.tab_id}' was not found.` : "Document has no writable tab.");
    }
    const tabId = targetTab.tabProperties.tabId;
    if (operation.type === "replace_text" || operation.type === "replace_all_text") {
      const count = countOccurrences(documentTabPlainText(targetTab), operation.find);
      if (
        operation.type === "replace_text" &&
        count !== operation.expected_match_count
      ) {
        throw new Error(
          `replace_text expected ${operation.expected_match_count} matches for '${operation.find}', found ${count}; no replacement was applied.`
        );
      }
      await docs.documents.batchUpdate({
        documentId: id,
        requestBody: {
          requests: [
            {
              replaceAllText: {
                containsText: { text: operation.find, matchCase: true },
                replaceText: operation.replace,
                tabsCriteria: { tabIds: [tabId] },
              },
            },
          ],
        },
      });
      continue;
    }
    if (operation.type === "insert_text") {
      await docs.documents.batchUpdate({
        documentId: id,
        requestBody: { requests: [{ insertText: { location: { index: operation.index, tabId }, text: operation.text } }] },
      });
      continue;
    }
    const endIndex = targetTab.documentTab?.body?.content?.at(-1)?.endIndex;
    if (!endIndex || endIndex < 2) throw new Error("Document body has no appendable end index.");
    await docs.documents.batchUpdate({
      documentId: id,
      requestBody: { requests: [{ insertText: { location: { index: endIndex - 1, tabId }, text: operation.text } }] },
    });
  }

  function flattenDocumentTabs(tabs: docs_v1.Schema$Tab[] | null | undefined): docs_v1.Schema$Tab[] {
    return (tabs ?? []).flatMap((tab) => [tab, ...flattenDocumentTabs(tab.childTabs)]);
  }

  function documentTabPlainText(tab: docs_v1.Schema$Tab): string {
    const documentTab = tab.documentTab;
    return documentPlainText({
      body: documentTab?.body,
      headers: documentTab?.headers,
      footers: documentTab?.footers,
      footnotes: documentTab?.footnotes,
    });
  }
  return operations.length;
}

async function initialiseSpreadsheet(
  id: string,
  initialSheets: Array<{ name: string; values?: CellValue[][] }>
): Promise<void> {
  const { sheets } = await apiClients();
  const current = await sheets.spreadsheets.get({
    spreadsheetId: id,
    fields: "sheets.properties(sheetId,title)",
  });
  const first = current.data.sheets?.[0]?.properties;
  if (!first?.sheetId) throw new Error("New spreadsheet has no default sheet.");
  await sheets.spreadsheets.batchUpdate({
    spreadsheetId: id,
    requestBody: {
      requests: [
        {
          updateSheetProperties: {
            properties: { sheetId: first.sheetId, title: initialSheets[0]?.name ?? "Sheet1" },
            fields: "title",
          },
        },
        ...initialSheets.slice(1).map((sheet) => ({ addSheet: { properties: { title: sheet.name } } })),
      ],
    },
  });
  for (const sheet of initialSheets) {
    if (sheet.values?.length) {
      await sheets.spreadsheets.values.update({
        spreadsheetId: id,
        range: `'${sheet.name.replace(/'/g, "''")}'!A1`,
        valueInputOption: "USER_ENTERED",
        requestBody: { values: stringValues(sheet.values) },
      });
    }
  }
}

async function updateSpreadsheet(id: string, operations: SheetOperation[]): Promise<number> {
  const { sheets } = await apiClients();
  for (const operation of operations) {
    if (operation.type === "write_range") {
      await sheets.spreadsheets.values.update({
        spreadsheetId: id,
        range: operation.range,
        valueInputOption: operation.input_option ?? "USER_ENTERED",
        requestBody: { values: stringValues(operation.values) },
      });
      continue;
    }
    if (operation.type === "append_rows") {
      await sheets.spreadsheets.values.append({
        spreadsheetId: id,
        range: operation.range,
        valueInputOption: operation.input_option ?? "USER_ENTERED",
        insertDataOption: "INSERT_ROWS",
        requestBody: { values: stringValues(operation.values) },
      });
      continue;
    }
    if (operation.type === "clear_range") {
      await sheets.spreadsheets.values.clear({
        spreadsheetId: id,
        range: operation.range,
        requestBody: {},
      });
      continue;
    }
    if (operation.type === "add_sheet") {
      await sheets.spreadsheets.batchUpdate({
        spreadsheetId: id,
        requestBody: { requests: [{ addSheet: { properties: { title: operation.name } } }] },
      });
      continue;
    }
    const metadata = await sheets.spreadsheets.get({
      spreadsheetId: id,
      fields: "sheets.properties(sheetId,title)",
    });
    const sheet = metadata.data.sheets?.find(
      (candidate) => candidate.properties?.title === operation.sheet_name
    );
    const sheetId = sheet?.properties?.sheetId;
    if (sheetId === undefined) throw new Error(`Worksheet '${operation.sheet_name}' was not found.`);
    await sheets.spreadsheets.batchUpdate({
      spreadsheetId: id,
      requestBody: {
        requests: [
          {
            updateSheetProperties: {
              properties: { sheetId, title: operation.new_name },
              fields: "title",
            },
          },
        ],
      },
    });
  }
  return operations.length;
}

function newObjectId(prefix: string): string {
  return `${prefix}_${randomUUID().replaceAll("-", "")}`;
}

function isEmptySlide(slide: slides_v1.Schema$Page): boolean {
  const visibleText = (slide.pageElements ?? []).some((element) =>
    (element.shape?.text?.textElements ?? []).some((textElement) =>
      Boolean(textElement.textRun?.content?.trim())
    )
  );
  const notesText = (
    slide.slideProperties?.notesPage?.pageElements ?? []
  ).some((element) =>
    (element.shape?.text?.textElements ?? []).some((textElement) =>
      Boolean(textElement.textRun?.content?.trim())
    )
  );
  return !visibleText && !notesText;
}

function findSpeakerNotesObjectId(slide: slides_v1.Schema$Page): string {
  const id = slide.slideProperties?.notesPage?.notesProperties?.speakerNotesObjectId;
  if (!id) throw new Error(`Slide ${slide.objectId ?? "(unknown)"} has no writable speaker notes shape.`);
  return id;
}

async function appendSlide(
  id: string,
  slide: { title?: string; body?: string; speaker_notes?: string }
): Promise<string> {
  const { slides } = await apiClients();
  const slideId = newObjectId("slide");
  await slides.presentations.batchUpdate({
    presentationId: id,
    requestBody: {
      requests: [
        {
          createSlide: {
            objectId: slideId,
            slideLayoutReference: { predefinedLayout: "TITLE_AND_BODY" },
          },
        },
      ],
    },
  });
  const presentation = await slides.presentations.get({ presentationId: id });
  const created = presentation.data.slides?.find((candidate) => candidate.objectId === slideId);
  if (!created) throw new Error("Slides API did not return the newly created slide.");
  const titleShape = created.pageElements?.find((element) => {
    const type = element.shape?.placeholder?.type;
    return type === "TITLE" || type === "CENTERED_TITLE";
  });
  const bodyShape = created.pageElements?.find((element) => element.shape?.placeholder?.type === "BODY");
  const requests: slides_v1.Schema$Request[] = [];
  if (slide.title && titleShape?.objectId) {
    requests.push({ insertText: { objectId: titleShape.objectId, insertionIndex: 0, text: slide.title } });
  }
  if (slide.body && bodyShape?.objectId) {
    requests.push({ insertText: { objectId: bodyShape.objectId, insertionIndex: 0, text: slide.body } });
  }
  if (slide.speaker_notes) {
    requests.push({
      insertText: {
        objectId: findSpeakerNotesObjectId(created),
        insertionIndex: 0,
        text: slide.speaker_notes,
      },
    });
  }
  if (requests.length) {
    await slides.presentations.batchUpdate({ presentationId: id, requestBody: { requests } });
  }
  return slideId;
}

async function updateSpeakerNotes(id: string, slideId: string, text: string): Promise<void> {
  const { slides } = await apiClients();
  const presentation = await slides.presentations.get({ presentationId: id });
  const slide = presentation.data.slides?.find((candidate) => candidate.objectId === slideId);
  if (!slide) throw new Error(`Slide '${slideId}' was not found.`);
  const objectId = findSpeakerNotesObjectId(slide);
  await slides.presentations.batchUpdate({
    presentationId: id,
    requestBody: {
      requests: [
        { deleteText: { objectId, textRange: { type: "ALL" } } },
        ...(text ? [{ insertText: { objectId, insertionIndex: 0, text } }] : []),
      ],
    },
  });
}

async function updatePresentation(id: string, operations: SlideOperation[]): Promise<number> {
  const { slides } = await apiClients();
  for (const operation of operations) {
    if (operation.type === "append_slide") {
      await appendSlide(id, operation);
      continue;
    }
    if (operation.type === "replace_text") {
      const presentation = await slides.presentations.get({ presentationId: id });
      const selected =
        operation.slide_id === undefined
          ? presentation.data
          : {
              ...presentation.data,
              slides: presentation.data.slides?.filter((slide) => slide.objectId === operation.slide_id),
            };
      if (operation.slide_id && !selected.slides?.length) {
        throw new Error(`Slide '${operation.slide_id}' was not found.`);
      }
      const count = countOccurrences(presentationPlainText(selected), operation.find);
      if (count !== operation.expected_match_count) {
        throw new Error(
          `replace_text expected ${operation.expected_match_count} matches for '${operation.find}', found ${count}; no replacement was applied.`
        );
      }
      await slides.presentations.batchUpdate({
        presentationId: id,
        requestBody: {
          requests: [
            {
              replaceAllText: {
                containsText: { text: operation.find, matchCase: true },
                replaceText: operation.replace,
                ...(operation.slide_id ? { pageObjectIds: [operation.slide_id] } : {}),
              },
            },
          ],
        },
      });
      continue;
    }
    if (operation.type === "update_speaker_notes") {
      await updateSpeakerNotes(id, operation.slide_id, operation.text);
      continue;
    }
    if (operation.type === "delete_slide") {
      await slides.presentations.batchUpdate({
        presentationId: id,
        requestBody: { requests: [{ deleteObject: { objectId: operation.slide_id } }] },
      });
      continue;
    }
    await slides.presentations.batchUpdate({
      presentationId: id,
      requestBody: {
        requests: [
          {
            updateSlidesPosition: {
              slideObjectIds: operation.slide_ids,
              insertionIndex: operation.insertion_index,
            },
          },
        ],
      },
    });
  }
  return operations.length;
}

export async function applyNativeOperations(
  type: NativeFileType,
  id: string,
  operations: DocumentOperation[] | SheetOperation[] | SlideOperation[]
): Promise<number> {
  if (type === "doc") return updateDocument(id, operations as DocumentOperation[]);
  if (type === "sheet") return updateSpreadsheet(id, operations as SheetOperation[]);
  return updatePresentation(id, operations as SlideOperation[]);
}
