// Reads spreadsheets that people upload. A file is never trusted: every size is limited, and only text and numbers are taken from it.

export class SheetError extends Error {
  /** A short code for the person who sent the file. */
  readonly code: string;
  constructor(code: string) {
    super(code);
    this.code = code;
  }
}
/** Cells as text, with the number that the row has in the file. */
export interface SheetRow { number: number; cells: string[] }

const mostCells = 500;
const mostCellText = 20_000;

/** Reads CSV as it arrives, so its size does not matter. Commas, double quotes and UTF-8, as spreadsheets export it. */
export async function* csvRows(stream: ReadableStream<Uint8Array>): AsyncGenerator<SheetRow> {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let cells: string[] = [];
  let cell = "";
  /** Within quotes, or right after one that may have ended them. */
  let quotes = "none" as "none" | "open" | "closed";
  let number = 1;
  let line = 1;
  let lastWasReturn = false;
  const endCell = () => { cells.push(cell); cell = ""; quotes = "none"; if (cells.length > mostCells) throw new SheetError("file_too_wide"); };
  function* read(text: string): Generator<SheetRow> {
    for (const character of text) {
      if (character === "\0") throw new SheetError("file_not_text");
      const isAfterReturn = lastWasReturn;
      lastWasReturn = false;
      if (quotes === "open") {
        if (character === '"') quotes = "closed";
        else { cell += character; if (character === "\n") line += 1; }
      } else if (character === '"' && quotes === "closed") { cell += '"'; quotes = "open"; }
      else if (character === '"' && cell === "") quotes = "open";
      else if (character === ",") endCell();
      else if (character === "\n" || character === "\r") {
        // Both together are one line end.
        if (character === "\n" && isAfterReturn) { number = line; continue; }
        lastWasReturn = character === "\r";
        endCell();
        yield { number, cells };
        cells = [];
        line += 1;
        number = line;
      } else if (quotes === "closed") throw new SheetError("file_quotes_invalid");
      else cell += character;
      if (cell.length > mostCellText) throw new SheetError("file_cell_too_long");
    }
  }
  const decode = (chunk?: Uint8Array) => {
    try {
      return chunk ? decoder.decode(chunk, { stream: true }) : decoder.decode();
    } catch {
      throw new SheetError("file_not_utf8");
    }
  };
  for await (const chunk of stream as unknown as AsyncIterable<Uint8Array>) yield* read(decode(chunk));
  yield* read(decode());
  if (quotes === "open") throw new SheetError("file_quotes_invalid");
  if (cell !== "" || cells.length > 0) { endCell(); yield { number, cells }; }
}

/** What an Excel file may unpack to. A small file can otherwise fill the memory. */
const mostUnpacked = 60_000_000;
const mostSheets = 50;
const mostColumns = mostCells;

interface Entry { method: number; start: number; packed: number }
/** The files within a ZIP file, from the list at its end. */
function entriesOf(file: Uint8Array): Map<string, Entry> {
  const view = new DataView(file.buffer, file.byteOffset, file.byteLength);
  const broken = () => new SheetError("file_not_excel");
  let end = file.length - 22;
  for (const first = Math.max(0, end - 65_535); end >= first && view.getUint32(end, true) !== 0x06054b50; end -= 1);
  if (end < 0 || view.getUint32(end, true) !== 0x06054b50) throw broken();
  const entries = new Map<string, Entry>();
  try {
    let at = view.getUint32(end + 16, true);
    for (let count = view.getUint16(end + 10, true); count > 0; count -= 1) {
      if (view.getUint32(at, true) !== 0x02014b50) throw broken();
      const [flags, method, packed] = [view.getUint16(at + 8, true), view.getUint16(at + 10, true), view.getUint32(at + 20, true)];
      const [nameLength, extraLength, noteLength, header] = [view.getUint16(at + 28, true), view.getUint16(at + 30, true), view.getUint16(at + 32, true), view.getUint32(at + 42, true)];
      const name = new TextDecoder().decode(file.subarray(at + 46, at + 46 + nameLength));
      if (flags & 1) throw new SheetError("file_has_password");
      if (view.getUint32(header, true) !== 0x04034b50) throw broken();
      const start = header + 30 + view.getUint16(header + 26, true) + view.getUint16(header + 28, true);
      if (start + packed > file.length) throw broken();
      entries.set(name.replace(/^\//, ""), { method, start, packed });
      at += 46 + nameLength + extraLength + noteLength;
    }
  } catch (error) {
    throw error instanceof SheetError ? error : broken();
  }
  return entries;
}

const named: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
const plain = (xml: string): string => xml.replace(/&(?:#x([0-9a-f]{1,6})|#(\d{1,7})|(amp|lt|gt|quot|apos));/gi, (whole, hex?: string, decimal?: string, name?: string) => {
  if (name) return named[name.toLowerCase()]!;
  const point = hex ? Number.parseInt(hex, 16) : Number(decimal);
  return point > 0 && point <= 0x10ffff ? String.fromCodePoint(point) : whole;
});
const attribute = (tag: string, name: string): string | null => {
  const found = new RegExp(`\\s${name}="([^"]*)"`).exec(tag);
  return found ? plain(found[1]!) : null;
};
/** The text in a cell or shared string. Its phonetic hints are not part of it. */
const textIn = (xml: string): string => [...xml.replace(/<(?:\w+:)?rPh\b[\s\S]*?<\/(?:\w+:)?rPh>/g, "").matchAll(/<(?:\w+:)?t(?:\s[^>]*)?>([^<]*)<\/(?:\w+:)?t>/g)].map(([, text]) => plain(text!)).join("");
const columnOf = (reference: string): number => [...(/^[A-Z]{1,3}/.exec(reference)?.[0] ?? "")].reduce((sum, letter) => sum * 26 + letter.charCodeAt(0) - 64, 0) - 1;

export interface Sheet { name: string; rows: SheetRow[] }
/** Reads the sheets of an Excel file (.xlsx). Formulas give the value that was saved with them. Hidden sheets are left out. */
export async function excelSheets(file: Uint8Array): Promise<Sheet[]> {
  const entries = entriesOf(file);
  let unpacked = 0;
  const read = async (path: string): Promise<string | null> => {
    const entry = entries.get(path);
    if (!entry) return null;
    if (entry.method !== 0 && entry.method !== 8) throw new SheetError("file_not_excel");
    const packed = new Blob([file.slice(entry.start, entry.start + entry.packed)]).stream();
    const decoder = new TextDecoder();
    let text = "";
    try {
      for await (const chunk of (entry.method === 8 ? packed.pipeThrough(new DecompressionStream("deflate-raw")) : packed) as unknown as AsyncIterable<Uint8Array>) {
        unpacked += chunk.length;
        if (unpacked > mostUnpacked) throw new SheetError("file_too_large");
        text += decoder.decode(chunk, { stream: true });
      }
    } catch (error) {
      throw error instanceof SheetError ? error : new SheetError("file_not_excel");
    }
    return text + decoder.decode();
  };
  const [book, links] = [await read("xl/workbook.xml"), await read("xl/_rels/workbook.xml.rels")];
  if (book === null || links === null) throw new SheetError("file_not_excel");
  const targets = new Map([...links.matchAll(/<(?:\w+:)?Relationship\s[^>]*>/g)].map(([tag]) => [attribute(tag, "Id"), attribute(tag, "Target") ?? ""]));
  const shared = [...(await read("xl/sharedStrings.xml") ?? "").matchAll(/<(?:\w+:)?si>([\s\S]*?)<\/(?:\w+:)?si>/g)].map(([, xml]) => textIn(xml!));
  const sheets: Sheet[] = [];
  const tags = [...book.matchAll(/<(?:\w+:)?sheet\s[^>]*>/g)];
  // Every workbook has one, so this one is damaged.
  if (tags.length === 0) throw new SheetError("file_not_excel");
  for (const [tag] of tags) {
    if ((attribute(tag, "state") ?? "visible") !== "visible") continue;
    if (sheets.length >= mostSheets) throw new SheetError("file_too_many_sheets");
    const target = targets.get(attribute(tag, "r:id")) ?? "";
    const xml = await read(target.startsWith("/") ? target.slice(1) : `xl/${target}`);
    // A chart sheet has no cells.
    if (xml === null || !/<(?:\w+:)?sheetData\b/.test(xml)) continue;
    sheets.push({ name: attribute(tag, "name") ?? "", rows: rowsIn(xml, shared) });
  }
  return sheets;
}

function rowsIn(xml: string, shared: string[]): SheetRow[] {
  const rows: SheetRow[] = [];
  let last = 0;
  for (const [, tag, body] of xml.matchAll(/<(?:\w+:)?row\b([^>]*?)(?:\/>|>([\s\S]*?)<\/(?:\w+:)?row>)/g)) {
    last = Number(attribute(tag!, "r") ?? last + 1);
    const cells: string[] = [];
    for (const [, head, content] of (body ?? "").matchAll(/<(?:\w+:)?c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/(?:\w+:)?c>)/g)) {
      const reference = attribute(head!, "r");
      const column = reference === null ? cells.length : columnOf(reference);
      if (column < 0 || column >= mostColumns) throw new SheetError("file_too_wide");
      while (cells.length < column) cells.push("");
      const value = plain(/<(?:\w+:)?v(?:\s[^>]*)?>([^<]*)<\/(?:\w+:)?v>/.exec(content ?? "")?.[1] ?? "");
      const type = attribute(head!, "t");
      const text = type === "s" ? shared[Number(value)] ?? "" : type === "inlineStr" ? textIn(content ?? "") : type === "e" ? "" : value;
      if (text.length > mostCellText) throw new SheetError("file_cell_too_long");
      cells[column] = text;
    }
    if (cells.some((text) => text.trim() !== "")) rows.push({ number: last, cells });
  }
  return rows;
}
