import { unzipSync } from "fflate";

/** What a file is. The app shows it, and it decides how the file is read. */
export type FileKind = "image" | "pdf" | "document" | "spreadsheet" | "slides" | "text";

const IMAGE_TYPES: [type: string, isIt: (bytes: Buffer) => boolean][] = [
  ["image/jpeg", (bytes) => startsWith(bytes, [0xff, 0xd8, 0xff])],
  ["image/png", (bytes) => startsWith(bytes, [0x89, 0x50, 0x4e, 0x47])],
  ["image/webp", (bytes) => ascii(bytes, 0, 4) === "RIFF" && ascii(bytes, 8, 12) === "WEBP"],
];

/** The one file that each kind of Office file has. */
const OFFICE_PARTS: [part: string, kind: FileKind][] = [
  ["word/document.xml", "document"],
  ["xl/workbook.xml", "spreadsheet"],
  ["ppt/presentation.xml", "slides"],
];

/** Goes by what is in the file, because its name and what the app says of it can be anything. Null for what cannot be read. */
export function kindOf(bytes: Buffer): FileKind | null {
  if (imageTypeOf(bytes)) return "image";
  // Some programs write a few bytes before it, and every reader allows that.
  if (bytes.subarray(0, 1024).includes("%PDF-")) return "pdf";
  if (startsWith(bytes, [0x50, 0x4b, 0x03, 0x04])) return officeKindOf(bytes);
  return decodeText(bytes) === null ? null : "text";
}

export function imageTypeOf(bytes: Buffer): string | null {
  return IMAGE_TYPES.find(([, isIt]) => isIt(bytes))?.[0] ?? null;
}

/** Null when it is no text. Excel and Notepad still save in the two older ways. */
export function decodeText(bytes: Buffer): string | null {
  if (startsWith(bytes, [0xff, 0xfe])) return new TextDecoder("utf-16le").decode(bytes);
  if (startsWith(bytes, [0xfe, 0xff])) return new TextDecoder("utf-16be").decode(bytes);
  if (hasControlCharacters(bytes)) return null;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder("windows-1252").decode(bytes);
  }
}

function officeKindOf(bytes: Buffer): FileKind | null {
  const names = new Set<string>();
  try {
    // Lists what is in it, and unpacks nothing.
    unzipSync(bytes, {
      filter: ({ name }) => {
        names.add(name);
        return false;
      },
    });
  } catch {
    return null;
  }
  return OFFICE_PARTS.find(([part]) => names.has(part))?.[1] ?? null;
}

/** Text has line breaks and tabs, and none of the others. Programs, sound and video are full of them. */
function hasControlCharacters(bytes: Buffer): boolean {
  return bytes.some((byte) => byte < 0x20 && byte !== 0x1b && (byte < 0x09 || byte > 0x0d));
}

function startsWith(bytes: Buffer, start: number[]): boolean {
  return start.every((byte, index) => bytes[index] === byte);
}

function ascii(bytes: Buffer, from: number, to: number): string {
  return bytes.toString("latin1", from, to);
}
