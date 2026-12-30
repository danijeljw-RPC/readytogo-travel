import type { FileStore } from "../src/lib/api.ts";

const latin = (text: string) => Buffer.from(text, "latin1");
const hex = (bytes: string, ...rest: Buffer[]) => Buffer.concat([Buffer.from(bytes, "hex"), ...rest]);

/** The smallest contents that count as each kind of file. */
export const samples: Record<string, Buffer> = {
  pdf: latin("%PDF-1.7\n%%EOF"),
  jpg: hex("ffd8ffe0", latin("JFIF")),
  jpeg: hex("ffd8ffe1", latin("Exif")),
  png: hex("89504e470d0a1a0a", latin("IHDR")),
  webp: latin("RIFF\x10\0\0\0WEBPVP8 "),
  heic: hex("00000018", latin("ftypheic\0\0\0\0mif1heic")),
  doc: hex("d0cf11e0a1b11ae1", Buffer.from("WordDocument", "utf16le")),
  docx: latin("PK\x03\x04[Content_Types].xml PK\x03\x04word/document.xml"),
  txt: Buffer.from("Grüße, 你好\n"),
};

export class MemoryFiles implements FileStore {
  readonly kept = new Map<string, Uint8Array>();
  isBroken = false;
  private readonly check = () => { if (this.isBroken) throw new Error("storage is down"); };
  put = async (key: string, body: Uint8Array) => { this.check(); this.kept.set(key, body); };
  get = async (key: string) => {
    this.check();
    const found = this.kept.get(key);
    return found ? { body: new Blob([new Uint8Array(found)]).stream() } : null;
  };
  delete = async (key: string) => { this.check(); this.kept.delete(key); };
}
