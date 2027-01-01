import { describe, expect, it } from "vitest";
import { csv } from "../src/lib/csv.ts";
import { csvRows, excelSheets, SheetError, type SheetRow } from "../src/lib/sheets.ts";
import { excel, zip } from "./excel.ts";

const codeOf = async (work: Promise<unknown>) => { const error = await work.catch((caught: unknown) => caught); expect(error).toBeInstanceOf(SheetError); return (error as SheetError).code; };

describe("CSV", () => {
  /** In pieces of this many bytes, which may cut a letter or a line end in half. */
  const read = async (input: string | Uint8Array, size = 1_000_000): Promise<SheetRow[]> => {
    const bytes = typeof input === "string" ? new TextEncoder().encode(input) : input;
    const stream = new ReadableStream<Uint8Array>({ start: (to) => { for (let at = 0; at < bytes.length; at += size) to.enqueue(bytes.slice(at, at + size)); to.close(); } });
    const rows: SheetRow[] = [];
    for await (const row of csvRows(stream)) rows.push(row);
    return rows;
  };

  it("gives back what we write ourselves, in pieces of any size", async () => {
    const rows = [["a", "b"], ["x,y", 'say "hi"'], ["two\r\nlines", ""], ["日本", "é"]];
    for (const size of [1, 2, 3, 7, 1000]) expect((await read(csv(rows[0]!, rows.slice(1)), size)).map(({ cells }) => cells)).toEqual(rows);
  });
  it("counts lines as an editor does", async () => {
    expect(await read('a,b\n"1\n2",3\r\n\n4')).toEqual([{ number: 1, cells: ["a", "b"] }, { number: 2, cells: ["1\n2", "3"] }, { number: 4, cells: [""] }, { number: 5, cells: ["4"] }]);
    expect(await read("a\r\rb")).toEqual([{ number: 1, cells: ["a"] }, { number: 2, cells: [""] }, { number: 3, cells: ["b"] }]);
    expect(await read("")).toEqual([]);
  });
  it.each([["a,\"b", "file_quotes_invalid"], ['"a"b', "file_quotes_invalid"], ["a\0", "file_not_text"], [",".repeat(600), "file_too_wide"], ["x".repeat(20_001), "file_cell_too_long"], [new Uint8Array([0x61, 0xff]), "file_not_utf8"], [new Uint8Array([0xe6]), "file_not_utf8"]])("refuses %#", async (input, code) => {
    expect(await codeOf(read(input))).toBe(code);
  });
});

describe("Excel files", () => {
  it("give their sheets with text and numbers, and the numbers of their rows", async () => {
    const file = excel({ "Rates & more": [["Code", "Price"], [null, null], ['<a> & "b"', 1.5], [null, 2]], Secret: [["x"]], Empty: [] }, ["Secret"]);
    expect(await excelSheets(file)).toEqual([
      { name: "Rates & more", rows: [{ number: 1, cells: ["Code", "Price"] }, { number: 3, cells: ['<a> & "b"', "1.5"] }, { number: 4, cells: ["", "2"] }] }, { name: "Empty", rows: [] }]);
  });
  it("read rich text, text in the cell, formulas and errors", async () => {
    const page = (cells: string) => zip({
      "xl/workbook.xml": '<x:workbook><x:sheets><x:sheet name="A" r:id="r1"/><x:sheet name="Chart" r:id="r2"/></x:sheets></x:workbook>',
      "xl/_rels/workbook.xml.rels": '<Relationships><Relationship Target="/xl/worksheets/a.xml" Id="r1"/><Relationship Target="chartsheets/b.xml" Id="r2"/></Relationships>',
      "xl/sharedStrings.xml": "<sst><si><r><t>One </t></r><r><rPr/><t xml:space=\"preserve\">&#65;&#x42;</t></r><rPh><t>no</t></rPh></si></sst>",
      "xl/worksheets/a.xml": `<worksheet><sheetData><row>${cells}</row></sheetData></worksheet>`, "xl/chartsheets/b.xml": "<chartsheet/>",
    });
    const file = page('<c t="s"><v>0</v></c><c r="C1" t="inlineStr"><is><t>in</t></is></c><c r="AA1"><f>1+1</f><v>2</v></c><c r="AB1" t="e"><v>#N/A</v></c><c r="AC1" t="str"><f>x</f><v>text</v></c>');
    const [sheet, ...others] = await excelSheets(file);
    expect(others).toEqual([]);
    expect(sheet!.rows[0]!.cells.map((text, column) => [column, text]).filter(([, text]) => text)).toEqual([[0, "One AB"], [2, "in"], [26, "2"], [28, "text"]]);
    expect(await codeOf(excelSheets(page('<c r="ZZZ1"><v>1</v></c>')))).toBe("file_too_wide");
  });
  it("are refused when broken, locked or made to fill the memory", async () => {
    const good = excel({ A: [["x"]] });
    for (const file of [new Uint8Array(), new TextEncoder().encode("code,price\n"), good.slice(0, -30), zip({ "other.txt": "x" })]) expect(await codeOf(excelSheets(file))).toBe("file_not_excel");
    const torn = good.slice();
    torn.fill(0xff, 60, 90);
    expect(await codeOf(excelSheets(torn))).toBe("file_not_excel");
    expect(await codeOf(excelSheets(zip({ "xl/workbook.xml": "x" }, { flags: 1 })))).toBe("file_has_password");
    const bomb = zip({ "xl/workbook.xml": " ".repeat(61_000_000), "xl/_rels/workbook.xml.rels": "" });
    expect(bomb.length).toBeLessThan(100_000);
    expect(await codeOf(excelSheets(bomb))).toBe("file_too_large");
  });
});
