import { setTimeout as delay } from "node:timers/promises";

import {
  type AssistantContent,
  type AssistantModelMessage,
  type FinishReason,
  type LanguageModelUsage,
  type ModelMessage,
  streamText,
  type TypedToolCall,
} from "ai";

import { takeTurn } from "../providers/pace.ts";
import { resolveModel } from "../providers/resolve-model.ts";
import {
  agentTools,
  isHidden,
  LINE_TOOLS,
  MAIL_TOOLS,
  MEMORY_TOOLS,
  READING_TOOLS,
  type ToolName,
  visibleTextOf,
  WORK_TOOLS,
} from "../tools/index.ts";
import type { MailAccess } from "../tools/mail-access.ts";
import type { MemoryAccess } from "../tools/memory-access.ts";
import { withoutUnknownLinks } from "../tools/read-web-pages.ts";
import { createWebAccess } from "../tools/web-access.ts";
import type { CallLine } from "../tools/call.ts";
import type { WorkDesk } from "../tools/work.ts";
import { contextRoom } from "./context-window.ts";
import { CONTINUE_INSTRUCTION, withoutLastWord } from "./continuation.ts";
import { DO_IT_NOW, isOnlyPromised } from "./promise.ts";
import { repairToolCall } from "./repair.ts";
import { AgentError, classifyFailure, errorMessage, isTooLong } from "./failure.ts";
import { instructionsFor, type PromptRole } from "./instructions.ts";
import { estimateTokens, fitContext, shortenToolResults, textOf, withoutToolSyntax } from "./messages.ts";
import { advance } from "./progress.ts";
import type { AgentEvent, AgentInput, AgentLimits, ReplyProgress } from "./types.ts";

const DEFAULT_LIMITS: AgentLimits = {
  attempts: 5,
  retryDelayMs: 1_000,
  modelSilenceMs: 90_000,
  toolMs: 60_000,
};
const MAX_TOOL_OUTPUT = 20_000;
/** When the provider still says it is too much after this many times, it is not the length that is wrong. */
const MOST_HALVINGS = 3;
/** These get all they need in their first message. */
const ROLES_WITHOUT_TOOLS: PromptRole[] = ["writer", "starter", "callStarter", "summarizer", "callSummarizer"];
/** Everything that these may link is in what they were given. */
const ROLES_WITH_KNOWN_LINKS: PromptRole[] = ["writer", "summarizer"];
/** No work needs this many. Without an end, a model that is stuck would ask for tools for good. */
const MOST_TOOL_STEPS = 60;
/** Steps with the same calls that show that it goes in circles. */
const SAME_STEPS = 3;
/** Someone is waiting for these, and thinking first takes Sarvam several seconds. */
const ROLES_IN_A_HURRY: PromptRole[] = ["caller", "callStarter", "callSummarizer"];
const OTHER_LETTERS = /(?!\p{Script=Latin})\p{L}/u;
const WITHOUT_THINKING = { llm: { reasoningEffort: "none" } };

/**
 * Answers the last message of `history`, and runs until the model is done. Every run ends with one
 * `finished`, `cancelled` or `failed` event. Pass each event to `advance` to keep the progress that
 * another run needs to go on from there.
 */
export async function* runAgent({
  history: firstHistory,
  progress: startingPoint = { steps: [], text: "" },
  signal,
  limits,
  compact,
  ...input
}: AgentInput): AsyncGenerator<AgentEvent, void, undefined> {
  const { attempts, retryDelayMs, ...timeouts } = { ...DEFAULT_LIMITS, ...limits };
  const run = new AbortController();
  const runSignal = signal ? AbortSignal.any([signal, run.signal]) : run.signal;
  let progress = startingPoint;
  let attempt = 1;
  let isReminded = false;
  let history = firstHistory;
  let canCompact = compact !== undefined;
  let mostTokens = contextRoom();
  let halvings = 0;

  try {
    while (true) {
      try {
        const handover = handoverOf(progress.steps, input.line ? textOf : visibleTextOf);
        if (handover === "done") {
          yield { type: "finished" };
          return;
        }
        if (toolCallsIn(progress.steps).length >= MOST_TOOL_STEPS + SAME_STEPS) {
          throw new AgentError("empty", "The model asks for tools without end", { isRetryable: false });
        }
        if (canCompact && compact && estimateTokens([...history, ...progress.steps]) > mostTokens) {
          canCompact = false;
          history = await compact();
        }
        await takeTurn(input.isBackground ?? false, runSignal);
        const events = streamStep({
          ...input,
          mustAnswer: isStuck(progress.steps),
          isFirstTry: attempt === 1,
          history,
          progress,
          mostTokens,
          ...(handover === "unsaid" && {
            role: input.role === "caller" ? "callStarter" : "starter",
            desk: undefined,
            history: [whatHasStarted(history, progress.steps)],
            progress: { steps: [], text: progress.text },
          }),
          signal: runSignal,
          ...timeouts,
        });
        let next = await events.next();
        while (!next.done) {
          progress = advance(progress, next.value);
          yield next.value;
          next = await events.next();
        }
        const step = next.value;
        attempt = 1;

        if (step.finishReason === "length") continue;

        const finished: AgentEvent = { type: "step", messages: step.messages, usage: step.usage };
        progress = advance(progress, finished);
        yield finished;

        if (step.toolCalls.length === 0) {
          // Without thinking, Sarvam now and then says that it does something and leaves it at that.
          if (input.line && !isReminded && !isTold(history) && isOnlyPromised(progress.steps)) {
            isReminded = true;
            progress = { ...progress, steps: [...progress.steps, { role: "user", content: DO_IT_NOW }] };
            continue;
          }
          yield { type: "finished" };
          return;
        }
      } catch (error) {
        runSignal.throwIfAborted();
        // Tokens can only be estimated, so the provider has the last word on what fits.
        if (isTooLong(error) && canCompact && compact) {
          canCompact = false;
          history = await compact();
          continue;
        }
        if (isTooLong(error) && halvings < MOST_HALVINGS) {
          halvings += 1;
          mostTokens = Math.min(mostTokens, estimateTokens([...history, ...progress.steps])) / 2;
          continue;
        }
        const { isRetryable, retryAfterMs, ...failure } = classifyFailure(error);
        if (!isRetryable || attempt >= attempts) {
          yield { type: "failed", failure };
          return;
        }
        const delayMs = retryAfterMs ?? backoff(retryDelayMs, attempt);
        attempt += 1;
        yield { type: "retrying", attempt, delayMs, failure };
        await delay(delayMs, undefined, { signal: runSignal });
      }
    }
  } catch (error) {
    if (!runSignal.aborted) throw error;
    yield { type: "cancelled" };
  } finally {
    run.abort();
  }
}

/**
 * Once work is started, the reply is over: left to itself, the model goes on to do that work here.
 * `unsaid` when it still has to tell the user, or to say what else it found out in that step. On a call the
 * user hears everything, and in the chat no drafts (`spokenIn`).
 */
function handoverOf(steps: ModelMessage[], spokenIn: typeof textOf): "done" | "unsaid" | null {
  const last = steps.at(-1);
  if (last?.role !== "tool") return null;
  const results = last.content.filter((part) => part.type === "tool-result");
  const hasStarted = results.some(
    ({ toolName, output }) => toolName === "startWork" && !output.type.startsWith("error"),
  );
  if (!hasStarted) return null;
  const hasSpoken = steps.some((message) => spokenIn(message) !== "");
  return hasSpoken && results.every(({ toolName }) => isHidden(toolName)) ? "done" : "unsaid";
}

/**
 * The same as words. With the calls in front of it, the model starts the work again or does it here, and
 * without its tools it writes calls into its reply.
 */
function whatHasStarted(history: ModelMessage[], steps: ModelMessage[]): ModelMessage {
  const asked = history.filter(({ role }) => role === "user").at(-1)?.content;
  const [started, found] = [[] as unknown[], [] as unknown[]];
  for (const { role, content } of steps.slice(-2)) {
    if (typeof content === "string") continue;
    for (const part of content) {
      if (role === "assistant" && part.type === "tool-call" && part.toolName === "startWork") {
        started.push(part.input);
      }
      if (role === "tool" && part.type === "tool-result" && !isHidden(part.toolName)) {
        found.push({ [part.toolName]: part.output });
      }
    }
  }
  const lines = [
    `The user wrote: ${typeof asked === "string" ? asked : JSON.stringify(asked)}`,
    `You have begun with: ${JSON.stringify(started)}`,
    ...(found.length > 0 ? [`You have found out already: ${JSON.stringify(found)}`] : []),
  ];
  return { role: "user", content: lines.join("\n\n") };
}

/** On a call, whether we told Dolphin that something has happened, and nobody asked it to do anything. */
function isTold(history: ModelMessage[]): boolean {
  const last = history.at(-1)?.content;
  return typeof last === "string" && last.startsWith("[");
}

/** It then has to answer with what it has. */
function isStuck(steps: ModelMessage[]): boolean {
  const calls = toolCallsIn(steps);
  const latest = calls.slice(-SAME_STEPS);
  const isInCircles = latest.length === SAME_STEPS && new Set(latest).size === 1;
  return isInCircles || calls.length >= MOST_TOOL_STEPS;
}

/** What each step that used tools asked for. */
function toolCallsIn(steps: ModelMessage[]): string[] {
  return steps.flatMap(({ role, content }) => {
    if (role !== "assistant" || typeof content === "string") return [];
    const asked = content.flatMap((part) =>
      part.type === "tool-call" ? [[part.toolName, part.input]] : [],
    );
    return asked.length > 0 ? [JSON.stringify(asked)] : [];
  });
}

function sharedBy<Name extends string, Shared>(tools: readonly Name[], shared: Shared): Record<Name, Shared> {
  return Object.fromEntries(tools.map((name) => [name, shared])) as Record<Name, Shared>;
}

/** Only Dolphin itself may change anything, in the chat or on a call. A helper reads web pages, so it must not get to the user's memory. */
function toolsFor(
  role: PromptRole,
  {
    mustAnswer,
    hasDesk,
    hasLine,
    hasMemory,
    hasMail,
  }: { mustAnswer: boolean; hasDesk: boolean; hasLine: boolean; hasMemory: boolean; hasMail: boolean },
): ToolName[] {
  if (ROLES_WITHOUT_TOOLS.includes(role)) return [];
  if (mustAnswer) return ["getCurrentTime"];
  if (role !== "dolphin" && role !== "caller") return READING_TOOLS;
  return [
    ...READING_TOOLS,
    ...(hasDesk ? WORK_TOOLS : []),
    ...(hasMemory ? MEMORY_TOOLS : []),
    ...(hasMail && role === "dolphin" ? MAIL_TOOLS : []),
    ...(hasLine ? LINE_TOOLS : []),
  ];
}

interface StepInput
  extends Pick<AgentLimits, "modelSilenceMs" | "toolMs">,
    Pick<
      AgentInput,
      | "history"
      | "userId"
      | "desk"
      | "line"
      | "style"
      | "wrapUpAt"
      | "timeZone"
      | "memoryContext"
      | "memoryAccess"
      | "mail"
    > {
  /** The starter only says that work has begun. */
  role?: PromptRole;
  /** It has done all that it may, and now has to say something. */
  mustAnswer: boolean;
  isFirstTry: boolean;
  progress: ReplyProgress;
  /** How much of the chat and of what the tools found is sent. */
  mostTokens: number;
  signal: AbortSignal;
}

interface StepResult {
  finishReason: FinishReason;
  toolCalls: TypedToolCall<typeof agentTools>[];
  messages: ModelMessage[];
  usage: LanguageModelUsage;
}

/** One answer from the model, and the tools it asks for. */
async function* streamStep({
  history,
  progress: { steps, text: textBefore },
  userId,
  role = "dolphin",
  desk: openDesk,
  line,
  style,
  isFirstTry,
  timeZone,
  memoryContext,
  memoryAccess,
  mail,
  mustAnswer,
  wrapUpAt,
  mostTokens,
  signal,
  modelSilenceMs,
  toolMs,
}: StepInput): AsyncGenerator<AgentEvent, StepResult, undefined> {
  const textToContinue = withoutLastWord(textBefore);
  const desk = openDesk?.();
  const webAccess = createWebAccess(userId, steps, { wrapUpAt, hasDesk: desk !== undefined });
  const result = streamText({
    model: resolveModel(),
    instructions: instructionsFor(role, new Date(), {
      underWay: await desk?.describe(),
      memory: memoryAccess && (memoryContext ?? ""),
      timeZone,
      mailAccount: mail?.account,
      style,
    }),
    messages: fitContext(
      style?.language === "English" && isFirstTry ? askForEnglish(history) : history,
      [
        ...steps,
        ...(textToContinue
          ? [
              { role: "assistant" as const, content: textToContinue },
              { role: "user" as const, content: CONTINUE_INSTRUCTION },
            ]
          : []),
      ],
      mostTokens,
    ),
    tools: agentTools,
    // Sarvam goes on calling tools when it has used some before. Without any on offer, it writes the
    // calls into its answer, so it always keeps the one that does no harm.
    activeTools: toolsFor(role, {
      mustAnswer,
      hasDesk: desk !== undefined,
      hasLine: line !== undefined,
      hasMemory: memoryAccess !== undefined,
      hasMail: mail !== undefined,
    }),
    toolsContext: {
      searchWeb: webAccess,
      readWebPages: webAccess,
      // Without a desk these two are not offered.
      startWork: desk as WorkDesk,
      stopWork: desk as WorkDesk,
      // Nor these without a call.
      sendToChat: line as CallLine,
      endCall: line as CallLine,
      // Without memory these four are not offered either.
      remember: memoryAccess as MemoryAccess,
      search_memory: memoryAccess as MemoryAccess,
      forget: memoryAccess as MemoryAccess,
      update_reminder: memoryAccess as MemoryAccess,
      // Nor these without a mailbox.
      ...sharedBy(MAIL_TOOLS, mail as MailAccess),
    },
    repairToolCall,
    ...(ROLES_IN_A_HURRY.includes(role) && { providerOptions: WITHOUT_THINKING }),
    abortSignal: signal,
    // Tries are counted in `runAgent`, which can also go on from a half-written answer.
    maxRetries: 0,
    timeout: { firstChunkMs: modelSilenceMs, chunkMs: modelSilenceMs, toolMs },
    onError: () => {},
  });

  let text = textBefore;
  let hasStarted = false;

  function* write(delta: string): Generator<AgentEvent> {
    // Models start with stray line breaks, and a continued text already ends with its own space.
    const added = hasStarted ? delta : delta.trimStart();
    if (!added) return;
    const isRewinding = !hasStarted && textToContinue !== textBefore;
    hasStarted = true;
    text = (isRewinding ? textToContinue : text) + added;
    yield isRewinding ? { type: "rewind", text } : { type: "text", text: added };
  }

  for await (const part of result.stream) {
    signal.throwIfAborted();

    switch (part.type) {
      case "text-delta":
        yield* write(part.text);
        break;
      case "tool-call":
        yield { type: "tool-call", callId: part.toolCallId, tool: part.toolName, input: part.input };
        break;
      case "tool-result":
        yield {
          type: "tool-result",
          callId: part.toolCallId,
          tool: part.toolName,
          output: part.output,
        };
        break;
      case "tool-error":
        yield {
          type: "tool-error",
          callId: part.toolCallId,
          tool: part.toolName,
          message: errorMessage(part.error),
        };
        break;
      case "abort":
        throw new AgentError("unavailable", `The model was silent for ${modelSilenceMs} ms`);
      case "error":
        throw part.error;
    }
  }
  signal.throwIfAborted();

  const [finishReason, rawFinishReason, toolCalls, messages, usage] = await Promise.all([
    result.finishReason,
    result.rawFinishReason,
    result.toolCalls,
    result.responseMessages,
    result.usage,
  ]);

  if (finishReason === "content-filter") {
    throw new AgentError("refused", "The provider blocked the answer", { isRetryable: false });
  }
  if (finishReason === "error" || rawFinishReason === undefined) {
    throw new AgentError("unavailable", "The model stopped before it finished its answer");
  }
  // The calls were cut off with the answer, and nothing has carried them out.
  if (finishReason === "length" && toolCalls.length > 0) {
    throw new AgentError("unavailable", "The model was cut off while it asked for a tool");
  }
  const written = withoutToolSyntax(text);
  const isWhole = ROLES_WITH_KNOWN_LINKS.includes(role) && finishReason !== "length";
  const clean = isWhole ? withoutUnknownLinks(written, history) : written;
  if (clean !== text) {
    text = clean;
    yield { type: "rewind", text };
  }
  const hasSpoken = text !== "" || steps.some((message) => textOf(message) !== "");
  const hasStalled = finishReason === "length" && !hasStarted;
  if (toolCalls.length === 0 && (!hasSpoken || hasStalled)) {
    throw new AgentError("empty", `The model wrote nothing (${finishReason})`);
  }

  return { finishReason, toolCalls, messages: toStepMessages(messages, text), usage };
}

/**
 * Says next to the last words of the user that they speak English now. In the instructions alone that loses
 * against what was said before: after some Hindi, Sarvam answered English in Hindi every time. It is only there
 * when the language changes, because with it the model has more trouble calling its tools.
 */
function askForEnglish(history: ModelMessage[]): ModelMessage[] {
  const last = history.at(-1);
  const answer = history.filter(({ role }) => role === "assistant").at(-1);
  if (last?.role !== "user" || typeof last.content !== "string") return history;
  if (!OTHER_LETTERS.test(last.content + (answer ? textOf(answer) : ""))) return history;
  const content = `${last.content}\n\n[I speak English now, so answer only in English.]`;
  return [...history.slice(0, -1), { ...last, content }];
}

/** The messages of a step, with the text exactly as it was sent, and no oversized tool output. */
function toStepMessages(messages: ModelMessage[], text: string): ModelMessage[] {
  const answerIndex = messages.findIndex(({ role }) => role === "assistant");
  const answer = messages[answerIndex] as AssistantModelMessage | undefined;
  const written: AssistantContent = text ? [{ type: "text", text }] : [];
  const parts = typeof answer?.content === "string" ? [] : (answer?.content ?? []);
  const content = [
    ...parts.filter(({ type }) => type === "reasoning"),
    ...written,
    ...parts.filter(({ type }) => type !== "reasoning" && type !== "text"),
  ];
  const step: ModelMessage[] = [
    ...(content.length > 0 ? [{ ...answer, role: "assistant" as const, content }] : []),
    ...messages.filter((_message, index) => index !== answerIndex),
  ];

  return shortenToolResults(step, MAX_TOOL_OUTPUT);
}

/** Doubles each time, with up to half taken off at random so that runs do not all retry at once. */
function backoff(firstDelayMs: number, attempt: number): number {
  return firstDelayMs * 2 ** (attempt - 1) * (1 - Math.random() / 2);
}
