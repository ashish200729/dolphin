import type { ModelMessage } from "ai";

import type { MAIL_TOOLS } from "../../agent-core/tools/index.ts";
import { addressesIn } from "./addresses.ts";

const BEFORE = "The user has not named ";
const AFTER = ". Say in your reply who it would go to";
const SENDING_TOOLS: string[] = ["send_mail", "reply_mail", "forward_mail", "send_draft"] satisfies (typeof MAIL_TOOLS)[number][];

/** What the model is told when it wants to send something to somebody whom the user has not named. */
export function askAbout(strangers: string[]): string {
  return `${BEFORE}${strangers.join(", ")}${AFTER}, with the full address, and ask whether to send it. When they say yes, call the tool again.`;
}

/**
 * Who the model was told to ask about in a reply. When the user answers that reply, they have seen who it is.
 * Only what our own tools refused counts, and never an address that merely came up: a mail can see to that.
 */
export function askedAboutIn(steps: ModelMessage[]): string[] {
  return steps.flatMap(({ role, content }) =>
    role !== "tool"
      ? []
      : content.flatMap((part) => {
          if (part.type !== "tool-result" || !SENDING_TOOLS.includes(part.toolName)) return [];
          if (part.output.type !== "error-text") return [];
          const [, from = ""] = part.output.value.split(BEFORE);
          return addressesIn(from.split(AFTER)[0] ?? "");
        }),
  );
}
