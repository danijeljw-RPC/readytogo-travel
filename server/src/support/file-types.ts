import { Buffer } from "node:buffer";

const starts = (file: Buffer, hex: string) => file.subarray(0, hex.length / 2).toString("hex") === hex;
const text = (file: Buffer, from: number, to: number) => file.toString("latin1", from, to);
const isJpeg = (file: Buffer) => starts(file, "ffd8ff");
const heicBrands = new Set(["heic", "heix", "heim", "heis", "hevc", "hevx", "mif1", "msf1"]);

/** What a customer may send, by the end of its name, and how its contents show that it is one. */
const types: Record<string, { contentType: string; matches: (file: Buffer) => boolean }> = {
  pdf: { contentType: "application/pdf", matches: (file) => text(file, 0, 1024).includes("%PDF-") },
  jpg: { contentType: "image/jpeg", matches: isJpeg },
  jpeg: { contentType: "image/jpeg", matches: isJpeg },
  png: { contentType: "image/png", matches: (file) => starts(file, "89504e470d0a1a0a") },
  webp: { contentType: "image/webp", matches: (file) => text(file, 0, 4) === "RIFF" && text(file, 8, 12) === "WEBP" },
  heic: { contentType: "image/heic", matches: (file) => text(file, 4, 8) === "ftyp" && heicBrands.has(text(file, 8, 12)) },
  // Old Office files and Windows installers share one container, so look for the document inside.
  doc: { contentType: "application/msword", matches: (file) => starts(file, "d0cf11e0a1b11ae1") && file.includes(Buffer.from("WordDocument", "utf16le")) },
  // A ZIP file with a document inside, and no macros.
  docx: {
    contentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    matches: (file) => starts(file, "504b0304") && file.includes("word/document.xml") && !file.includes("vbaProject.bin"),
  },
  // Windows can save text in two-byte letters, which start with a mark. Any other zero byte means it is not text.
  txt: { contentType: "text/plain", matches: (file) => file.length > 0 && (starts(file, "fffe") || starts(file, "feff") || !file.includes(0)) },
};

/** The type of a file whose name and contents agree, or null for anything we do not take. */
export function contentTypeOf(name: string, file: Uint8Array): string | null {
  const type = types[/\.([a-z]+)$/i.exec(name)?.[1]?.toLowerCase() ?? ""];
  return type?.matches(Buffer.from(file.buffer, file.byteOffset, file.byteLength)) ? type.contentType : null;
}

/** The last part of a path, without characters that hide or reorder the rest of the name. */
export function safeName(given: string): string {
  const name = (given.split(/[/\\]/).at(-1) ?? "").replace(/\p{C}/gu, "").trim();
  const end = /\.[^.]{1,5}$/.exec(name)?.[0] ?? "";
  // By whole characters, so that none is cut in half.
  return [...name.slice(0, name.length - end.length)].slice(0, 200 - end.length).join("") + end;
}
