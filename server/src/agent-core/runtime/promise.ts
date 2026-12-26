import type { ModelMessage, ToolResultPart } from "ai";

import { textOf } from "./messages.ts";

/** The name of a tool is what it writes when it means to call it. */
const NAMES = /\b(?:endCall|sendToChat|startWork|stopWork|searchWeb|readWebPages|search_memory|update_reminder)\b/u;
/**
 * Words for doing what only a tool can do, as something that goes on, comes next or is done, and for not
 * knowing what a search may find. Any tool that worked makes them true.
 */
const PROMISES = [
  NAMES,
  /\b(?:i'?ll|i will|let me|i'?m|i am|i'?m going to|gonna)\b[^.?!]{0,60}\b(?:search|look(?:ing)?|check|find|send|put|research|pull|dig|get(?:ting)? (?:it|that|those|them)|start)(?:ing)?\b/iu,
  /(?:^|[.!?…]\s*|,\s*)(?:searching|sending|looking|checking|on it|got (?:it|them)[.,]? sending)\b/iu,
  /\b(?:sent|it'?s|it is|they'?re|put it|done)\b[^.?!]{0,30}\b(?:in|to|into) (?:the|your) chat\b/iu,
  /(?:ढूँढ|ढूंढ|खोज|भेज|check|search|research|find|send|पता)[^।.?!]{0,30}(?:रहा हूँ|रही हूँ|रहा हूं|रही हूं|ता हूँ|ती हूँ|ता हूं|ती हूं|दिया|दूँगा|दूँगी)/iu,
  /\bi (?:don'?t|do not)\b[^.?!]{0,20}\b(?:remember|(?:have|see) (?:anything|any|it|that|this))\b/iu,
  /याद नहीं/iu,
];
/** Words for having changed what Dolphin remembers. A tool that only looked does not make them true. */
const CHANGES = [
  /\b(?:i'?ll|i will|let me|i'?m going to|gonna)\b[^.?!]{0,60}\b(?:remember|remind|mark|keep (?:it|that|this) in mind|from now on)\b/iu,
  /\b(?:i'?ve|i have|i|done),?(?: just| already| now)? (?:set|saved|cancell?ed|moved|deleted|forgotten|removed|erased)\b/iu,
  /(?:^|[.!…,]\s*)reminder (?:is |has been )?(?:set|saved|cancell?ed|moved)\b|\bgone for good\b|\b(?:it'?s|that'?s) (?:deleted|removed|gone)\b/iu,
  /(?:हटा|मिटा|भुला|delete)[^।.?!]{0,20}(?:दिया|दी|गया|गई)/iu,
  /(?:याद|reminder)[^।.?!]{0,30}(?:रखूँगा|रखूँगी|रखूंगा|रखूंगी|दूँगा|दूँगी|दूंगा|दूंगी|ऊँगा|ऊँगी|ऊंगा|ऊंगी|रहा हूँ|रही हूँ|देता हूँ|देती हूँ|दिया|दी है)/iu,
];

export const DO_IT_NOW =
  "[What you said is not true yet: nothing was looked up, saved, deleted, changed or sent. Only calling the tool for it does that. Call it now and say nothing. A rule that you agreed to is saved with remember. When forget has only found what could be meant, call it again with the ids. If there is really nothing left to do, answer with one word.]";

const LOOKING: string[] = ["getCurrentTime", "searchWeb", "readWebPages", "search_memory"];
/** What the memory tools say when they have changed nothing, such as `forget` when it only finds what could be meant. */
const OUTCOMES = ["saved", "deleted", "updated"];

function hasChanged({ toolName, output }: ToolResultPart): boolean {
  if (LOOKING.includes(toolName)) return false;
  if (output.type !== "json" || typeof output.value !== "object" || output.value === null) return true;
  const result = output.value as Record<string, unknown>;
  return OUTCOMES.every((outcome) => result[outcome] !== false);
}

/** Whether a reply says that something is being done, and nothing was. To ask whether to do it is no promise. */
export function isOnlyPromised(steps: ModelMessage[]): boolean {
  const worked = steps.flatMap(({ role, content }) =>
    role === "tool"
      ? content.filter((part): part is ToolResultPart => part.type === "tool-result" && !part.output.type.startsWith("error"))
      : [],
  );
  const words = steps.map(textOf).join(" ").replace(/[^.!?।…]*\?/gu, " ");
  const isSaid = (patterns: RegExp[]) => patterns.some((pattern) => pattern.test(words));
  return (worked.length === 0 && isSaid(PROMISES)) || (!worked.some(hasChanged) && isSaid(CHANGES));
}
