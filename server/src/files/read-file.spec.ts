import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { strToU8, zipSync } from "fflate";

import { type AttachedFile, describeFiles } from "./attached-file.ts";
import { type FileKind, kindOf } from "./file-kind.ts";
import { readFile } from "./read-file.ts";

const signal = new AbortController().signal;
const zip = (files: Record<string, string>) =>
  Buffer.from(zipSync(Object.fromEntries(Object.entries(files).map(([name, text]) => [name, strToU8(text)]))));
const read = (bytes: Buffer) => readFile(kindOf(bytes) as FileKind, bytes, signal);

const cells = (xml: string) =>
  zip({
    "xl/workbook.xml": `<workbook><sheets><sheet name="Kharcha &amp; co" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    "xl/_rels/workbook.xml.rels": `<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>`,
    "xl/sharedStrings.xml": `<sst><si><t>Chai</t></si><si><r><t>Pani</t></r><r><t xml:space="preserve"> puri</t></r></si></sst>`,
    "xl/styles.xml": `<styleSheet><numFmts><numFmt numFmtId="164" formatCode="&quot;day&quot; 0.00"/><numFmt numFmtId="165" formatCode="dd/mm/yyyy"/></numFmts><cellStyleXfs><xf numFmtId="14"/></cellStyleXfs><cellXfs><xf numFmtId="0"/><xf numFmtId="14"/><xf numFmtId="164"/><xf numFmtId="165"/></cellXfs></styleSheet>`,
    "xl/worksheets/sheet1.xml": `<worksheet><sheetData>${xml}</sheetData></worksheet>`,
  });

describe("kindOf", () => {
  it("goes by what is in a file", () => {
    assert.equal(kindOf(Buffer.from([0xff, 0xd8, 0xff, 0xe0])), "image");
    assert.equal(kindOf(Buffer.from("\n%PDF-1.7\n")), "pdf");
    assert.equal(kindOf(Buffer.from("नमस्ते,1\n")), "text");
    assert.equal(kindOf(zip({ "word/document.xml": "" })), "document");
    assert.equal(kindOf(zip({ "xl/workbook.xml": "" })), "spreadsheet");
    assert.equal(kindOf(zip({ "ppt/presentation.xml": "" })), "slides");
  });

  it("refuses what cannot be read", () => {
    assert.equal(kindOf(zip({ "photos/a.jpg": "" })), null);
    assert.equal(kindOf(Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x01])), null);
    assert.equal(kindOf(Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70])), null);
  });
});

describe("readFile", () => {
  it("reads the text of Word files, with their tables", async () => {
    const xml = `<w:document><w:body>
      <w:p><w:pPr><w:tabs><w:tab w:val="left"/></w:tabs></w:pPr><w:r><w:t>Deposit: ₹50,000 &amp; no more</w:t></w:r></w:p>
      <w:p><w:r><w:t>A</w:t><w:tab/><w:t>B</w:t><w:br/><w:t>C</w:t></w:r><w:del><w:r><w:delText>gone</w:delText></w:r></w:del></w:p>
      <w:tbl><w:tr><w:tc><w:p><w:r><w:t>Month</w:t></w:r></w:p></w:tc><w:tc><w:p/></w:tc><w:tc><w:p><w:r><w:t>Rent</w:t></w:r></w:p></w:tc></w:tr></w:tbl>
    </w:body></w:document>`;
    assert.deepEqual(await read(zip({ "word/document.xml": xml })), {
      text: "Deposit: ₹50,000 & no more\nA\tB\nC\nMonth | | Rent |",
    });
  });

  it("reads spreadsheets, with dates as dates and empty cells in their place", async () => {
    const bytes = cells(
      `<row r="1"><c r="A1" t="s"><v>0</v></c><c r="C1" t="s"><v>1</v></c></row><row r="2"/>` +
        `<row r="3"><c r="A3" s="1"><v>46361</v></c><c r="B3" s="3" t="n"><v>46362.75</v></c><c r="C3" s="2"><v>46361</v></c><c r="D3" t="b"><v>1</v></c><c r="E3" t="inlineStr"><is><t>ok</t></is></c></row>`,
    );
    assert.deepEqual(await read(bytes), {
      text: "[Sheet: Kharcha & co]\nChai |  | Pani puri\n2026-12-05 | 2026-12-06 18:00 | 46361 | TRUE | ok",
    });
  });

  it("reads slides in their order", async () => {
    const slide = (text: string) => `<p:sld><a:p><a:r><a:t>${text}</a:t></a:r></a:p></p:sld>`;
    const bytes = zip({ "ppt/presentation.xml": "", "ppt/slides/slide10.xml": slide("Last"), "ppt/slides/slide2.xml": slide("First") });
    assert.deepEqual(await read(bytes), { text: "[Slide 1]\nFirst\n\n[Slide 2]\nLast" });
  });

  it("reads text that is not UTF-8", async () => {
    assert.deepEqual(await read(Buffer.from("\ufeffCafé", "utf16le")), { text: "Café" });
    assert.deepEqual(await read(Buffer.from("Café", "latin1")), { text: "Café" });
  });

  it("says why a file cannot be read", async () => {
    assert.deepEqual(await read(Buffer.from("%PDF-1.7 nothing")), { problem: "It is damaged and could not be opened." });
    assert.deepEqual(await read(Buffer.from("  \n ")), { problem: "There is no text in it." });
    assert.deepEqual(await read(zip({ "word/document.xml": " ".repeat(41 * 1024 * 1024) })), { problem: "There is too much in it to open." });
  });

  it("keeps no more of a long file than the model can see, and says so", async () => {
    const contents = await read(Buffer.from("word ".repeat(100_000)));
    assert.ok("text" in contents && contents.text.length < 151_000);
    assert.match(contents.text, /The file goes on/);
  });

  it("takes no longer for a file that is broken on purpose", async () => {
    const startedAt = Date.now();
    await read(cells(`<row><c><v`.repeat(200_000)));
    await read(zip({ "word/document.xml": "<w:t ".repeat(400_000) }));
    assert.ok(Date.now() - startedAt < 5_000);
  });
});

describe("describeFiles", () => {
  const file = (name: string, text: string): AttachedFile => ({ id: name, name, kind: "text", size: 1, width: null, height: null, contents: { text } });

  it("shares the room out, and gives what short files leave over to long ones", () => {
    const text = describeFiles([file("long.txt", "word ".repeat(60_000)), file("short.txt", "Only this.")]);
    assert.match(text, /File 1: long\.txt[\s\S]*goes on[\s\S]*File 2: short\.txt\nWhat is in it:\nOnly this\.\n/);
    // A quarter of 128,000 tokens is about 128,000 letters.
    assert.ok(text.length > 100_000 && text.length < 140_000, String(text.length));
  });

  it("says what it does not know", () => {
    const { contents: _contents, ...unread } = file("a.pdf", "");
    const text = describeFiles([unread, { ...unread, contents: { problem: "It is protected with a password." } }]);
    assert.match(text, /not been opened yet[\s\S]*could not be read\. It is protected with a password\./);
    assert.equal(describeFiles([]), "");
  });
});
