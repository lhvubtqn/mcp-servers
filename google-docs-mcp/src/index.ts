#!/usr/bin/env node
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { getDriveFile, nativeFileType } from "./drive.js";
import {
  applyNativeOperations,
  createNativeFile,
  type CellValue,
  type DocumentOperation,
  type SheetOperation,
  type SlideOperation,
} from "./mutations.js";
import { readNativeFile } from "./readers.js";
import { readUploadedFile } from "./uploaded.js";

const server = new Server(
  { name: "google-docs-mcp", version: "0.1.0" },
  { capabilities: { tools: {} } }
);

const DetailSchema = z.enum(["standard", "full"]).default("standard");
const IncludeImagesSchema = z.enum(["none", "metadata", "content"]).default("none");
const ReadGdocsInput = z.object({
  file: z.string().min(1).describe("Google Docs, Sheets, or Slides URL, or its Drive file ID."),
  detail: DetailSchema.describe("standard returns semantic Markdown; full also includes formulas, notes, links, and structural metadata."),
  tab_id: z.string().min(1).optional().describe("For Docs only: exact document tab ID."),
  include_images: IncludeImagesSchema.describe("For Docs only: none omits images, metadata lists them, content also returns image blocks for vision-capable clients."),
  sheet_name: z.string().min(1).optional().describe("For Sheets only: exact worksheet name."),
  range: z.string().min(1).optional().describe("For Sheets only: A1 range, such as A1:F20."),
});
const ReadGdriveInput = ReadGdocsInput.describe(
  "Reads native Workspace files as Markdown and supported uploaded Drive files as extracted text."
);

const CellValueSchema = z.union([z.string(), z.number(), z.boolean(), z.null()]);
const MatrixSchema = z.array(z.array(CellValueSchema)).min(1);
const CreateBase = z.object({
  file_type: z.enum(["doc", "sheet", "slide"]),
  name: z.string().min(1).max(255),
  parent_folder_id: z.string().regex(/^[A-Za-z0-9_-]{10,}$/, "Expected a Drive folder ID.").optional(),
  initial_content: z.unknown().optional(),
});
const DocumentInitialSchema = z.object({
  text: z.string().optional(),
  tabs: z.array(z.object({ title: z.string().min(1), text: z.string().optional() })).min(1).optional(),
}).strict();
const SheetInitialSchema = z
  .object({
    sheets: z
      .array(z.object({ name: z.string().min(1), values: MatrixSchema.optional() }))
      .min(1)
      .optional(),
  })
  .strict();
const SlideInitialSchema = z
  .object({
    slides: z
      .array(
        z
          .object({
            title: z.string().optional(),
            body: z.string().optional(),
            speaker_notes: z.string().optional(),
          })
          .refine((slide) => slide.title !== undefined || slide.body !== undefined || slide.speaker_notes !== undefined, {
            message: "Each initial slide needs title, body, or speaker_notes.",
          })
      )
      .min(1)
      .optional(),
  })
  .strict();

const DocumentOperationSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("replace_text"),
    find: z.string().min(1),
    replace: z.string(),
    expected_match_count: z.number().int().min(0),
    tab_id: z.string().min(1).optional(),
  }),
  z.object({ type: z.literal("replace_all_text"), find: z.string().min(1), replace: z.string(), tab_id: z.string().min(1).optional() }),
  z.object({ type: z.literal("insert_text"), index: z.number().int().min(1), text: z.string().min(1), tab_id: z.string().min(1).optional() }),
  z.object({ type: z.literal("append_text"), text: z.string().min(1), tab_id: z.string().min(1).optional() }),
  z.object({ type: z.literal("create_tab"), title: z.string().min(1), parent_tab_id: z.string().min(1).optional(), index: z.number().int().min(0).optional(), text: z.string().optional() }),
  z.object({ type: z.literal("rename_tab"), tab_id: z.string().min(1), title: z.string().min(1) }),
  z.object({ type: z.literal("delete_tab"), tab_id: z.string().min(1) }),
]);
const SheetOperationSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("write_range"),
    range: z.string().min(1),
    values: MatrixSchema,
    input_option: z.enum(["RAW", "USER_ENTERED"]).optional(),
  }),
  z.object({
    type: z.literal("append_rows"),
    range: z.string().min(1),
    values: MatrixSchema,
    input_option: z.enum(["RAW", "USER_ENTERED"]).optional(),
  }),
  z.object({ type: z.literal("clear_range"), range: z.string().min(1) }),
  z.object({ type: z.literal("add_sheet"), name: z.string().min(1).max(100) }),
  z.object({
    type: z.literal("rename_sheet"),
    sheet_name: z.string().min(1),
    new_name: z.string().min(1).max(100),
  }),
]);
const SlideOperationSchema = z.union([
  z
    .object({
      type: z.literal("append_slide"),
      title: z.string().optional(),
      body: z.string().optional(),
      speaker_notes: z.string().optional(),
    })
    .refine((slide) => slide.title !== undefined || slide.body !== undefined || slide.speaker_notes !== undefined, {
      message: "append_slide needs title, body, or speaker_notes.",
    }),
  z.object({
    type: z.literal("replace_text"),
    find: z.string().min(1),
    replace: z.string(),
    expected_match_count: z.number().int().min(0),
    slide_id: z.string().min(1).optional(),
  }),
  z.object({ type: z.literal("update_speaker_notes"), slide_id: z.string().min(1), text: z.string() }),
  z.object({ type: z.literal("delete_slide"), slide_id: z.string().min(1) }),
  z.object({
    type: z.literal("reorder_slide"),
    slide_ids: z.array(z.string().min(1)).min(1),
    insertion_index: z.number().int().min(0),
  }),
]);
const UpdateBase = z.object({
  file: z.string().min(1).describe("Native Google Docs, Sheets, or Slides URL, or Drive file ID."),
  operations: z.array(z.unknown()).min(1).max(100),
});

function textResult(text: string, images: Array<{ data: string; mimeType: string }> = []) {
  return {
    content: [
      { type: "text" as const, text },
      ...images.map((image) => ({ type: "image" as const, data: image.data, mimeType: image.mimeType })),
    ],
  };
}

function parseInitialContent(fileType: "doc" | "sheet" | "slide", value: unknown) {
  if (value === undefined) return undefined;
  if (fileType === "doc") return DocumentInitialSchema.parse(value);
  if (fileType === "sheet") return SheetInitialSchema.parse(value);
  return SlideInitialSchema.parse(value);
}

function parseOperations(
  type: "doc" | "sheet" | "slide",
  operations: unknown[]
): DocumentOperation[] | SheetOperation[] | SlideOperation[] {
  if (type === "doc") {
    return operations.map((operation) => DocumentOperationSchema.parse(operation) as DocumentOperation);
  }
  if (type === "sheet") {
    return operations.map((operation) => {
      const parsed = SheetOperationSchema.parse(operation);
      if ("values" in parsed) {
        return { ...parsed, values: parsed.values as CellValue[][] } as SheetOperation;
      }
      return parsed as SheetOperation;
    });
  }
  return operations.map((operation) => SlideOperationSchema.parse(operation) as SlideOperation);
}

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: "read_gdocs_file",
      description:
        "Read a native Google Docs, Sheets, or Slides file by URL or Drive ID. Uses Drive metadata to safely detect its type. Returns semantic Markdown: Docs prose/tables, Sheets tables per worksheet, or slides with title/body/text/speaker notes. Docs can include image metadata or image blocks for vision-capable clients. Use detail='full' for formulas, notes, links, and structural metadata.",
      inputSchema: {
        type: "object",
        properties: {
          file: { type: "string", description: "Google Workspace URL or Drive ID." },
          detail: { type: "string", enum: ["standard", "full"], default: "standard" },
          tab_id: { type: "string", description: "Exact document tab ID; Docs only. Omit to read every document tab." },
          include_images: { type: "string", enum: ["none", "metadata", "content"], default: "none", description: "Docs only. content returns every image as a native MCP image block, up to 10 MiB each." },
          sheet_name: { type: "string", description: "Exact worksheet name; Sheets only." },
          range: { type: "string", description: "A1 range such as A1:F20; Sheets only." },
        },
        required: ["file"],
      },
    },
    {
      name: "read_gdrive_file",
      description:
        "Read a Google Drive file by URL or ID. Native Docs/Sheets/Slides delegate to read_gdocs_file. Uploaded DOCX, PDF, XLSX, RTF, CSV, and plain text are extracted into text/Markdown; unsupported binary formats fail clearly and are never returned as base64.",
      inputSchema: {
        type: "object",
        properties: {
          file: { type: "string", description: "Google Drive URL or Drive ID." },
          detail: { type: "string", enum: ["standard", "full"], default: "standard" },
          tab_id: { type: "string", description: "Exact document tab ID; applies to native Docs." },
          include_images: { type: "string", enum: ["none", "metadata", "content"], default: "none", description: "Native Docs only. content returns every image as a native MCP image block, up to 10 MiB each." },
          sheet_name: { type: "string", description: "Exact worksheet name; applies to native Sheets." },
          range: { type: "string", description: "A1 range; applies to native Sheets." },
        },
        required: ["file"],
      },
    },
    {
      name: "create_gdocs_file",
      description:
        "Create a native Google Doc, Sheet, or Slide deck and optionally seed it. initial_content is typed by file_type: doc {text?,tabs?:[{title,text?}]}; sheet {sheets:[{name,values:[[...]]}]}; slide {slides:[{title?,body?,speaker_notes?}]}. Returns the ID, edit URL, name, and native MIME type.",
      inputSchema: {
        type: "object",
        properties: {
          file_type: { type: "string", enum: ["doc", "sheet", "slide"] },
          name: { type: "string", description: "New file name." },
          parent_folder_id: { type: "string", description: "Optional Drive folder ID." },
          initial_content: {
            type: "object",
            description:
              "doc: {text?:string,tabs?:[{title:string,text?:string}]}; sheet: {sheets:[{name:string,values:(string|number|boolean|null)[][]}]}; slide: {slides:[{title?:string,body?:string,speaker_notes?:string}]}.",
          },
        },
        required: ["file_type", "name"],
      },
    },
    {
      name: "update_gdocs_file",
      description:
        "Mutate a native Google Doc, Sheet, or Slide deck using a typed operations array. Docs: replace_text (requires expected_match_count), replace_all_text, insert_text(index), append_text, create_tab, rename_tab, delete_tab. Docs text operations target tab_id or the first tab when omitted. Sheets: write_range, append_rows, clear_range, add_sheet, rename_sheet. Slides: append_slide, replace_text (requires expected_match_count), update_speaker_notes, delete_slide, reorder_slide. Operations are applied in order and invalid file-specific operations are rejected.",
      inputSchema: {
        type: "object",
        properties: {
          file: { type: "string", description: "Native Google Workspace URL or Drive ID." },
          operations: {
            type: "array",
            minItems: 1,
            description:
              "Docs examples: {type:'replace_text',find:'draft',replace:'final',expected_match_count:1,tab_id:'...'}, {type:'create_tab',title:'Appendix',text:'Notes'}, {type:'rename_tab',tab_id:'...',title:'Archive'}. Sheets: {type:'write_range',range:'Sheet1!A1:B2',values:[['a','b'],[1,2]]}, {type:'append_rows',range:'Sheet1!A:C',values:[[1,2,3]]}. Slides: {type:'append_slide',title:'Q3',body:'Results',speaker_notes:'Discuss wins'}, {type:'update_speaker_notes',slide_id:'...',text:'...'}, {type:'reorder_slide',slide_ids:['...'],insertion_index:0}.",
            items: { type: "object" },
          },
        },
        required: ["file", "operations"],
      },
    },
  ],
}));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const name = request.params.name;
  const args = request.params.arguments ?? {};
  try {
    if (name === "read_gdocs_file") {
      const input = ReadGdocsInput.parse(args);
      const file = await getDriveFile(input.file);
      const type = nativeFileType(file.mimeType);
      if (!type) {
        throw new Error(`'${file.name}' is not a native Google Docs, Sheets, or Slides file. Use read_gdrive_file.`);
      }
      const result = await readNativeFile(type, file.id, {
        detail: input.detail,
        tabId: input.tab_id,
        includeImages: input.include_images,
        sheetName: input.sheet_name,
        range: input.range,
      });
      return textResult(result.text, result.images);
    }
    if (name === "read_gdrive_file") {
      const input = ReadGdriveInput.parse(args);
      const file = await getDriveFile(input.file);
      const type = nativeFileType(file.mimeType);
      const result = type
        ? await readNativeFile(type, file.id, {
            detail: input.detail,
            tabId: input.tab_id,
            includeImages: input.include_images,
            sheetName: input.sheet_name,
            range: input.range,
          })
        : { text: await readUploadedFile(file.id, file.name, file.mimeType), images: [] };
      return textResult(result.text, result.images);
    }
    if (name === "create_gdocs_file") {
      const input = CreateBase.parse(args);
      const result = await createNativeFile({
        fileType: input.file_type,
        name: input.name,
        parentFolderId: input.parent_folder_id,
        initialContent: parseInitialContent(input.file_type, input.initial_content),
      });
      return textResult(JSON.stringify(result, null, 2));
    }
    if (name === "update_gdocs_file") {
      const input = UpdateBase.parse(args);
      const file = await getDriveFile(input.file);
      const type = nativeFileType(file.mimeType);
      if (!type) throw new Error(`'${file.name}' is not a mutable native Google Workspace file.`);
      const applied = await applyNativeOperations(type, file.id, parseOperations(type, input.operations));
      return textResult(
        JSON.stringify({ id: file.id, name: file.name, file_type: type, operations_applied: applied }, null, 2)
      );
    }
    return { isError: true, content: [{ type: "text" as const, text: `Unknown tool: ${name}` }] };
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    return { isError: true, content: [{ type: "text" as const, text: `Error calling ${name}: ${message}` }] };
  }
});

async function main(): Promise<void> {
  await server.connect(new StdioServerTransport());
}

main().catch((error: unknown) => {
  console.error("Fatal error starting google-docs-mcp:", error);
  process.exit(1);
});
