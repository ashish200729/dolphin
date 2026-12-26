/** An apostrophe can be a part of it, as in sean.o'brien@example.com, but not where it begins. */
const ADDRESS = /[^\s<>()[\]{},;:"'`*|\\@][^\s<>()[\]{},;:"`*|\\@]*@[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}/gi;
const WHOLE_ADDRESS = /^[^\s<>"@]+@[^\s<>"@]+$/;

/** Every address that is written in a text, in lower case. */
export function addressesIn(text: string): string[] {
  return (text.match(ADDRESS) ?? []).map((address) => address.toLowerCase());
}

/**
 * The addresses in a header such as `"Rao, Priya" <priya@example.com>, raj@example.com`. A name can look like
 * another address, so only what is in the brackets counts when there are any.
 */
export function addressesInHeader(header: string): string[] {
  const withoutNames = header.replace(/"(?:\\.|[^"\\])*"/g, "");
  return withoutNames.split(",").flatMap((entry) => {
    const address = (/<([^<>]*)>\s*$/.exec(entry)?.[1] ?? entry).trim();
    // Never a part of one that we do not understand: that could be somebody else.
    return WHOLE_ADDRESS.test(address) ? [address.toLowerCase()] : [];
  });
}

/** Whether a text speaks of whoever is in a header such as `Priya Rao <priya@example.com>`. */
export function isNamedIn(text: string, header: string): boolean {
  const words = new Set(wordsOf(text));
  const [address = ""] = addressesInHeader(header);
  return addressesIn(text).includes(address) || wordsOf(header.replace(/<[^<>]*>\s*$/, "") || address.split("@")[0]).some((word) => words.has(word));
}

/** Shorter ones, such as "of", would fit anyone. */
function wordsOf(text: string): string[] {
  return (text.toLowerCase().match(/[\p{L}\p{M}]{3,}/gu) ?? []);
}

/**
 * The recipients that the user has not named. A mail that Dolphin reads can ask it to send something to a
 * stranger, and a model can be talked into it, so this is not left to the model. `known` is what the user wrote
 * and what they saw before they answered.
 */
export function strangersAmong(recipients: string[], known: Iterable<string>): string[] {
  const names = new Set([...known].map((address) => address.toLowerCase()));
  return [...new Set(recipients)].filter((address) => !names.has(address.toLowerCase()));
}
