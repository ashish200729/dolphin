import { getDocumentProxy } from "unpdf";

import { CUT_SHORT } from "./attached-file.ts";
import { type FileKind, decodeText } from "./file-kind.ts";
import { lookAtImage } from "./look-at-image.ts";
import { TooMuchInside, textOfDocument, textOfSlides, textOfSpreadsheet } from "./office.ts";
import { MOST_SCANNED_PAGES, readScan } from "./read-scan.ts";

/** What is in a file, in words, or why Dolphin cannot know it. */
export type FileContents = { text: string } | { problem: string };

/** About as much as the model gets to see of one file. It is kept with the message, so it should not be more. */
const LONGEST_TEXT = 150_000;
/** A page with less than this has only a page number or a stamp on it, and the rest is a picture. */
const FEW_LETTERS = 20;

const EMPTY = "There is no text in it.";
const DAMAGED = "It is damaged and could not be opened.";
const PROTECTED = "It is protected with a password, and only a copy without one can be read.";
const TOO_MUCH = "There is too much in it to open.";

/** Throws only when it is worth trying again, such as when the model is overloaded. */
export async function readFile(kind: FileKind, bytes: Buffer, signal: AbortSignal): Promise<FileContents> {
  const text = kind === "image" ? await lookAtImage(bytes, signal) : kind === "pdf" ? await readPdf(bytes, signal) : unpack(kind, bytes);
  if (typeof text !== "string") return text;
  // Runs of empty lines and spaces mean nothing, and the model would have to read them all.
  const tidy = text.replace(/[^\S\n]+$/gm, "").replace(/\n{3,}/g, "\n\n").trim();
  if (!tidy) return { problem: EMPTY };
  return { text: tidy.length > LONGEST_TEXT ? `${tidy.slice(0, LONGEST_TEXT)}\n${CUT_SHORT}` : tidy };
}

function unpack(kind: Exclude<FileKind, "image" | "pdf">, bytes: Buffer): string | FileContents {
  try {
    switch (kind) {
      case "document":
        return textOfDocument(bytes);
      case "spreadsheet":
        return textOfSpreadsheet(bytes);
      case "slides":
        return textOfSlides(bytes);
      case "text":
        return decodeText(bytes) ?? "";
    }
  } catch (error) {
    return { problem: error instanceof TooMuchInside ? TOO_MUCH : DAMAGED };
  }
}

async function readPdf(bytes: Buffer, signal: AbortSignal): Promise<string | FileContents> {
  const read = await readPages(bytes, signal);
  if ("problem" in read) return read;
  const { pages, total } = read;
  const isScan = pages.every((text) => text.replace(/\s/g, "").length < FEW_LETTERS);
  if (!isScan) return numbered(pages);
  if (total > MOST_SCANNED_PAGES) {
    return { problem: `It is a scan of ${total} pages, and only scans of up to ${MOST_SCANNED_PAGES} pages can be read.` };
  }
  const scanned = await readScan(bytes, signal);
  return scanned?.some(Boolean) ? numbered(scanned) : { problem: "It is a scan, and its pages could not be read." };
}

async function readPages(bytes: Buffer, signal: AbortSignal): Promise<{ pages: string[]; total: number } | { problem: string }> {
  try {
    // It takes over the memory it is given.
    const pdf = await getDocumentProxy(new Uint8Array(bytes));
    try {
      const pages: string[] = [];
      let length = 0;
      for (let number = 1; number <= pdf.numPages && length < LONGEST_TEXT; number += 1) {
        signal.throwIfAborted();
        const page = await pdf.getPage(number);
        const { items } = await page.getTextContent();
        const text = items.map((item) => ("str" in item ? item.str + (item.hasEOL ? "\n" : "") : "")).join("");
        page.cleanup();
        pages.push(text);
        length += text.length;
      }
      return { pages, total: pdf.numPages };
    } finally {
      await pdf.loadingTask.destroy();
    }
  } catch (error) {
    signal.throwIfAborted();
    return { problem: error instanceof Error && error.name === "PasswordException" ? PROTECTED : DAMAGED };
  }
}

/** So that Dolphin can say where something stands, and knows which pages it has not seen. */
function numbered(pages: string[]): string {
  return pages
    .map((text, index) => `[Page ${index + 1}]\n${text.trim() || "(There is no text on this page. It may be a picture.)"}`)
    .join("\n\n");
}
