import "dotenv/config";

import { Composio } from "@composio/core";

import { GMAIL_TOOLS, GMAIL_VERSION } from "../src/connectors/gmail/gmail-client.ts";

/**
 * Compares every call that we make to Gmail with what Composio says of its tools in the version that we use:
 * that the tool is there, that it knows every input we give, and that we leave out none it needs. Reads no mail.
 */
const apiKey = (process.env.COMPOSIO_API_KEY ?? "").trim();
if (!apiKey) throw new Error("Set COMPOSIO_API_KEY in .env");
const composio = new Composio({ apiKey, allowTracking: false });

const problems = await Promise.all(
  Object.entries(GMAIL_TOOLS).map(async ([slug, inputs]) => {
    try {
      const { inputParameters, version } = await composio.tools.getRawComposioToolBySlug(slug, { version: GMAIL_VERSION });
      const known = Object.keys(inputParameters?.properties ?? {});
      const needed = inputParameters?.required ?? [];
      return [
        ...(version === GMAIL_VERSION ? [] : [`is version ${version}`]),
        ...inputs.filter((name) => !known.includes(name)).map((name) => `does not know ${name}`),
        ...needed.filter((name) => !(inputs as readonly string[]).includes(name)).map((name) => `needs ${name}`),
      ].map((problem) => `${slug} ${problem}`);
    } catch (error) {
      return [`${slug} is not there: ${error instanceof Error ? error.message : String(error)}`];
    }
  }),
).then((lists) => lists.flat());

const { meta } = await composio.toolkits.get("gmail");
const newest = meta.availableVersions?.toSorted().at(-1);
console.log(`We use ${GMAIL_VERSION}. The newest is ${newest}.`);
console.log(problems.length === 0 ? `All ${Object.keys(GMAIL_TOOLS).length} calls fit.` : problems.join("\n"));
process.exit(problems.length === 0 ? 0 : 1);
