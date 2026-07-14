# google-docs-mcp

A stdio MCP server that reads and edits Google Docs, Sheets, Slides, and
supported uploaded Drive files as the authenticated user.

It exposes exactly four tools:

- `read_gdocs_file` — semantic Markdown for native Docs, Sheets, and Slides.
- `read_gdrive_file` — native Workspace files plus supported uploaded files.
- `create_gdocs_file` — creates native Docs, Sheets, or Slides with optional content.
- `update_gdocs_file` — applies typed, file-specific mutations.

## Setup

1. In Google Cloud Console, create a **Desktop app** OAuth client and enable:
   **Google Drive API**, **Google Docs API**, **Google Sheets API**, and
   **Google Slides API**. Configure the consent screen for the requested
   read/write scopes.
2. Save the downloaded client JSON as:

   ```bash
   mkdir -p ~/.config/google-docs-mcp
   cp ~/Downloads/client_secret_*.json ~/.config/google-docs-mcp/client_secret.json
   ```

3. Install, build, and authorize once in a local terminal:

   ```bash
   cd /Users/vle/theiconic/mcp-servers/google-docs-mcp
   npm install
   npm run build
   npm run auth
   ```

`npm run auth` opens a local loopback receiver at `127.0.0.1:53683`, prints
the browser consent URL, and writes the token to
`~/.config/google-docs-mcp/token.json` with file mode `0600`. The MCP server
does **not** initiate interactive authorization; it reports a clear error until
this one-time step has completed.

Set `GOOGLE_DOCS_MCP_CLIENT_SECRET_PATH` and/or
`GOOGLE_DOCS_MCP_TOKEN_PATH` to use different files.

## Run

```bash
npm start
```

Example client configuration:

```json
{
  "mcpServers": {
    "google-docs": {
      "command": "node",
      "args": ["/Users/vle/theiconic/mcp-servers/google-docs-mcp/dist/index.js"]
    }
  }
}
```

`npm run dev` compiles then starts the same stdio server.

## Reading

Both reader tools accept a native Google URL or a Drive ID. The resolver accepts
standard `/d/<id>` URLs and `?id=<id>` Drive URLs only from `google.com`
domains.

`read_gdocs_file` first uses Drive metadata to identify the native file type:

- Docs become prose, headings, lists, links, and Markdown tables. Every Google
  Docs tab is returned by default; pass `tab_id` to read one specific tab.
- Sheets become a Markdown table for each worksheet. Pass `sheet_name` and
  optional `range` (such as `A1:F20`) to limit a Sheets response.
- Slides become slide-by-slide Markdown with title, text, and speaker notes.
- `detail: "full"` includes available formulas, cell notes, hyperlinks, IDs,
  and structural metadata. The default is semantic Markdown.

For Docs, `include_images` defaults to `"none"`. Set it to `"metadata"` to
append image IDs, alt text, and dimensions to the Markdown, or `"content"` to
also return each embedded image as a native MCP image block for a
vision-capable client. Image content is limited to 10 MiB per image.

`read_gdrive_file` delegates native files to the same reader. It also extracts:

| Format | Extraction |
| --- | --- |
| DOCX | Mammoth text extraction |
| PDF | Per-page text via PDF.js (scanned/image-only PDFs have no extractable text) |
| XLSX | Markdown table per workbook sheet |
| CSV | Markdown table |
| RTF | Basic text extraction |
| Plain text | UTF-8 text |

It intentionally does not use PDF/image conversion fallbacks and never emits
binary data or base64. Other uploaded formats fail with their MIME type and
file name.

## Creating files

`create_gdocs_file` uses `file_type: "doc" | "sheet" | "slide"`, a `name`,
optional `parent_folder_id`, and optional typed `initial_content`.

```json
{ "file_type": "doc", "name": "Brief", "initial_content": { "text": "## Draft\nHello", "tabs": [{ "title": "Appendix", "text": "Sources" }] } }
```

```json
{
  "file_type": "sheet",
  "name": "Budget",
  "initial_content": {
    "sheets": [{ "name": "Forecast", "values": [["Month", "Revenue"], ["Jul", 1200]] }]
  }
}
```

```json
{
  "file_type": "slide",
  "name": "Review",
  "initial_content": {
    "slides": [{ "title": "Q3", "body": "Results", "speaker_notes": "Discuss wins" }]
  }
}
```

The result contains `id`, `url`, `name`, and `mimeType`.

## Updating files

`update_gdocs_file` accepts a native file URL/ID and applies `operations` in
order. A file's native type is detected through Drive before operation
validation.

### Documents

```json
{
  "file": "https://docs.google.com/document/d/FILE_ID/edit",
  "operations": [
    { "type": "replace_text", "find": "DRAFT", "replace": "FINAL", "expected_match_count": 1, "tab_id": "TAB_ID" },
    { "type": "insert_text", "index": 1, "text": "Status\n" },
    { "type": "append_text", "text": "\nApproved." },
    { "type": "replace_all_text", "find": "old", "replace": "new" }
  ]
}
```

`replace_text` counts exact case-sensitive matches before writing and fails if
the count differs. `insert_text.index` is the Google Docs UTF-16 document
index (the body begins at `1`). Docs text operations take an optional `tab_id`;
when omitted, they target the first document tab. `detail: "full"` exposes the
tab IDs and hierarchy. Use `create_tab`, `rename_tab`, and `delete_tab` to
manage document tabs; `create_tab` accepts `title`, optional `parent_tab_id`,
optional zero-based `index`, and optional initial `text`.

### Sheets

```json
{
  "file": "SHEET_ID",
  "operations": [
    { "type": "write_range", "range": "Forecast!A1:B2", "values": [["Month", "Revenue"], ["Jul", 1200]] },
    { "type": "append_rows", "range": "Forecast!A:B", "values": [["Aug", 1300]], "input_option": "USER_ENTERED" },
    { "type": "clear_range", "range": "Forecast!C2:C100" },
    { "type": "add_sheet", "name": "Archive" },
    { "type": "rename_sheet", "sheet_name": "Archive", "new_name": "FY25 Archive" }
  ]
}
```

Values may be strings, numbers, booleans, or `null`. `input_option` is
`USER_ENTERED` by default or `RAW`.

### Slides

```json
{
  "file": "PRESENTATION_ID",
  "operations": [
    { "type": "append_slide", "title": "Q4", "body": "Targets", "speaker_notes": "Explain assumptions" },
    { "type": "replace_text", "find": "Targets", "replace": "Goals", "expected_match_count": 1 },
    { "type": "update_speaker_notes", "slide_id": "slide-object-id", "text": "Updated notes" },
    { "type": "reorder_slide", "slide_ids": ["slide-object-id"], "insertion_index": 0 },
    { "type": "delete_slide", "slide_id": "slide-object-id" }
  ]
}
```

Find `slide_id` values with `read_gdocs_file` and `detail: "full"`.
Slide `replace_text` is exact and case-sensitive; it also checks
`expected_match_count` before modifying anything. It may be limited to one
slide with optional `slide_id`.

## Notes

- OAuth scopes grant read/write access to Docs, Sheets, Slides, and Drive
  files accessible to the authorizing user. Workspace policy and API quotas
  still apply.
- Operations run sequentially. A failing operation stops later operations; APIs
  do not provide a cross-operation transaction.
- This project is a stdio server: do not write logs to stdout, because stdout
  is reserved for MCP protocol messages.
