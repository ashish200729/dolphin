import { strFromU8, unzipSync } from "fflate";

/** Unpacked. A small file can be made to unpack into more than the server has room for. */
const MOST_UNPACKED = 40 * 1024 * 1024;
/** A cell far to the right would otherwise be led up to by thousands of empty ones. */
const MOST_COLUMNS = 256;
const DAY_MS = 86_400_000;
/** Day 0 of a spreadsheet, and what the old ones from a Mac are ahead. */
const FIRST_DAY = Date.UTC(1899, 11, 30);
const MAC_DAYS = 1_462;

/** What is unpacked is more than we take. */
export class TooMuchInside extends Error {}

type Parts = Record<string, string>;

export function textOfDocument(bytes: Uint8Array): string {
  const xml = unpack(bytes, (name) => name === "word/document.xml")["word/document.xml"] ?? "";
  let text = "";
  let isInText = false;
  let isInRun = false;
  let cells = 0;
  for (const { type, name, value } of readXml(xml)) {
    if (type === "text") {
      if (isInText) text += value;
    } else if (name === "t") {
      isInText = type === "open";
    } else if (name === "r") {
      isInRun = type === "open";
    } else if (name === "tc") {
      cells += type === "open" ? 1 : -1;
      if (type === "close") text = `${text.trimEnd()} | `;
    } else if (type === "close" && name === "tr") {
      text += "\n";
    } else if (type === "close" && name === "p") {
      text += cells > 0 ? " " : "\n";
    } else if (type === "open" && isInRun && (name === "br" || name === "tab")) {
      text += name === "br" ? "\n" : "\t";
    }
  }
  return text;
}

export function textOfSlides(bytes: Uint8Array): string {
  const slides = Object.entries(unpack(bytes, (name) => /^ppt\/slides\/slide\d+\.xml$/.test(name)))
    .map(([name, xml]) => ({ number: Number(/\d+/.exec(name)?.[0]), xml }))
    .sort((a, b) => a.number - b.number);
  return slides
    .map(({ xml }, index) => {
      let text = "";
      let isInText = false;
      for (const { type, name, value } of readXml(xml)) {
        if (type === "text") text += isInText ? value : "";
        else if (name === "t") isInText = type === "open";
        else if (name === "br" || (name === "p" && type === "close")) text += "\n";
      }
      return `[Slide ${index + 1}]\n${text.trim()}`;
    })
    .join("\n\n");
}

/** One line for each row, with a bar between the cells. A formula shows what it came to. */
export function textOfSpreadsheet(bytes: Uint8Array): string {
  const parts = unpack(bytes, (name) =>
    /^xl\/(?:workbook\.xml|_rels\/workbook\.xml\.rels|sharedStrings\.xml|styles\.xml|worksheets\/[^/]+\.xml)$/.test(name),
  );
  const strings = sharedStringsOf(parts["xl/sharedStrings.xml"] ?? "");
  const dateStyles = dateStylesOf(parts["xl/styles.xml"] ?? "");
  const files = new Map<string, string>();
  for (const { name, attributes } of tags(parts["xl/_rels/workbook.xml.rels"])) {
    if (name === "Relationship") files.set(attributes.Id ?? "", (attributes.Target ?? "").replace(/^\/?(?:xl\/)?/, "xl/"));
  }

  const sheets: string[] = [];
  let firstDay = FIRST_DAY;
  for (const { name, attributes } of tags(parts["xl/workbook.xml"])) {
    if (name === "workbookPr" && /^(?:1|true)$/.test(attributes.date1904 ?? "")) firstDay += MAC_DAYS * DAY_MS;
    if (name !== "sheet") continue;
    const xml = parts[files.get(attributes.id ?? "") ?? ""];
    if (xml === undefined) continue;
    const show = (value: string, type: string | undefined, style: string | undefined) => {
      if (type === "s") return strings[Number(value)] ?? "";
      if (type === "b") return value === "1" ? "TRUE" : "FALSE";
      const isDate = (type === undefined || type === "n") && value !== "" && dateStyles.has(Number(style ?? 0));
      return isDate ? toDate(Number(value), firstDay) : value;
    };
    sheets.push(`[Sheet: ${attributes.name ?? ""}]\n${rowsOf(xml, show).join("\n")}`);
  }
  return sheets.join("\n\n");
}

function rowsOf(
  xml: string,
  show: (value: string, type: string | undefined, style: string | undefined) => string,
): string[] {
  const rows: string[] = [];
  let row: string[] = [];
  let cell: Record<string, string> = {};
  let value = "";
  let isInValue = false;
  for (const token of readXml(xml)) {
    const { type, name } = token;
    if (type === "text") {
      if (isInValue) value += token.value;
    } else if (name === "v" || name === "t") {
      isInValue = type === "open";
    } else if (name === "c" && type === "open") {
      cell = token.attributes;
      value = "";
    } else if (name === "c") {
      const column = columnOf(cell.r) ?? row.length;
      if (column < MOST_COLUMNS && value !== "") {
        while (row.length < column) row.push("");
        row[column] = show(value, cell.t, cell.s).replace(/\s*\n\s*/g, " ");
      }
    } else if (name === "row" && type === "close") {
      if (row.length > 0) rows.push(row.join(" | "));
      row = [];
    }
  }
  return rows;
}

/** Counts from 0, so that C7 is 2. */
function columnOf(place: string | undefined): number | null {
  const letters = /^[A-Z]{1,3}/.exec(place ?? "")?.[0];
  if (!letters) return null;
  return [...letters].reduce((column, letter) => column * 26 + letter.charCodeAt(0) - 64, 0) - 1;
}

function sharedStringsOf(xml: string): string[] {
  const strings: string[] = [];
  let text = "";
  let isInText = false;
  let isInReading = false;
  for (const { type, name, value } of readXml(xml)) {
    if (type === "text") text += isInText && !isInReading ? value : "";
    else if (name === "t") isInText = type === "open";
    // How a Japanese word is read aloud, which stands beside the word itself.
    else if (name === "rPh") isInReading = type === "open";
    else if (name === "si" && type === "open") text = "";
    else if (name === "si") strings.push(text);
  }
  return strings;
}

/** Dates are stored as numbers, and only their style says that they are dates. */
function dateStylesOf(xml: string): Set<number> {
  const formats = new Map<string, string>();
  const dates = new Set<number>();
  let isInCells = false;
  let style = 0;
  for (const { type, name, attributes } of readXml(xml)) {
    if (name === "cellXfs") isInCells = type === "open";
    if (type !== "open") continue;
    if (name === "numFmt") formats.set(attributes.numFmtId ?? "", attributes.formatCode ?? "");
    if (name !== "xf" || !isInCells) continue;
    const id = Number(attributes.numFmtId);
    // Without what stands in quotes or brackets, such as a currency or a colour.
    const format = formats.get(attributes.numFmtId ?? "")?.replace(/"[^"]*"|\[[^\]]*\]|\\./g, "") ?? "";
    if ((id >= 14 && id <= 17) || id === 22 || /[yd]/i.test(format)) dates.add(style);
    style += 1;
  }
  return dates;
}

function toDate(days: number, firstDay: number): string {
  const date = new Date(firstDay + Math.round(days * DAY_MS));
  if (Number.isNaN(date.getTime())) return String(days);
  const [day = "", time = ""] = date.toISOString().split("T");
  return Number.isInteger(days) ? day : `${day} ${time.slice(0, 5)}`;
}

function unpack(bytes: Uint8Array, isWanted: (name: string) => boolean): Parts {
  let size = 0;
  const files = unzipSync(bytes, {
    filter: ({ name, originalSize }) => {
      if (!isWanted(name)) return false;
      size += originalSize;
      if (size > MOST_UNPACKED) throw new TooMuchInside("The file is too large once it is unpacked");
      return true;
    },
  });
  return Object.fromEntries(Object.entries(files).map(([name, data]) => [name, strFromU8(data)]));
}

interface XmlToken {
  type: "open" | "close" | "text";
  /** Without its namespace. */
  name: string;
  attributes: Record<string, string>;
  value: string;
}

const TOKEN = /<(\/?)(?:[\w-]+:)?([\w-]+)([^<>]*)>|([^<]+)/g;
const ATTRIBUTE = /(?:[\w-]+:)?([\w-]+)="([^"]*)"/g;
const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

/**
 * Goes through the file once from start to end, so that one that is broken on purpose takes no longer than
 * another. An empty element opens and closes.
 */
function* readXml(xml: string): Generator<XmlToken> {
  for (const [, slash, name = "", rest = "", words] of xml.matchAll(TOKEN)) {
    if (words !== undefined) {
      yield { type: "text", name: "", attributes: {}, value: decodeEntities(words) };
      continue;
    }
    if (slash) {
      yield { type: "close", name, attributes: {}, value: "" };
      continue;
    }
    const attributes = Object.fromEntries(
      [...rest.matchAll(ATTRIBUTE)].map(([, key = "", value = ""]) => [key, decodeEntities(value)]),
    );
    yield { type: "open", name, attributes, value: "" };
    if (rest.endsWith("/")) yield { type: "close", name, attributes: {}, value: "" };
  }
}

function* tags(xml = ""): Generator<XmlToken> {
  for (const token of readXml(xml)) if (token.type === "open") yield token;
}

function decodeEntities(text: string): string {
  return text.replace(/&(?:#(\d{1,7})|#x([\da-f]{1,6})|(\w+));/gi, (whole, decimal, hex, name) => {
    if (name) return ENTITIES[name] ?? whole;
    const code = decimal ? Number(decimal) : Number.parseInt(hex, 16);
    return code <= 0x10ffff ? String.fromCodePoint(code) : "";
  });
}
