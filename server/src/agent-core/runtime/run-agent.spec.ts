import assert from "node:assert/strict";
import { once } from "node:events";
import type { IncomingHttpHeaders, ServerResponse } from "node:http";
import { afterEach, beforeEach, describe, it, mock } from "node:test";

import { APICallError } from "ai";

import {
  listen,
  replyWithError,
  replyWithText,
  replyWithToolCall,
  replyWithToolCalls,
  type Respond,
  sendChunk,
  sendData,
} from "../../testing/model-server.ts";
import {
  type AgentEvent,
  type AgentInput,
  type MemoryAccess,
  type NewJob,
  runAgent,
  textOf,
  visibleTextOf,
  type WorkDesk,
  withoutUnknownLinks,
} from "../index.ts";
import { classifyFailure } from "./failure.ts";

interface ModelRequest {
  path: string | undefined;
  headers: IncomingHttpHeaders;
  body: {
    model: string;
    messages: Array<{ role: string; content: string }>;
    max_tokens?: number;
    tools?: unknown[];
    stream_options?: { include_usage?: boolean };
  };
}

const FAST = { attempts: 3, retryDelayMs: 1 };
const question = [{ role: "user" as const, content: "What time is it?" }];

let replies: Respond[];
let requests: ModelRequest[];
let stopServer: () => void;
let stalledReplyClosed: Promise<unknown>;

async function collect(events: AsyncIterable<AgentEvent>): Promise<AgentEvent[]> {
  const collected: AgentEvent[] = [];
  for await (const event of events) collected.push(event);
  return collected;
}

function sentText(events: AgentEvent[]): string {
  return events.reduce((text, event) => {
    if (event.type === "rewind") return event.text;
    return event.type === "text" ? text + event.text : text;
  }, "");
}

function stepsOf(events: AgentEvent[]): AgentInput["history"] {
  return events.flatMap((event) => (event.type === "step" ? event.messages : []));
}

function replyThenStall(response: ServerResponse) {
  stalledReplyClosed = once(response, "close");
  sendChunk(response, { content: "Hello" });
}

it("takes out links to a part of an address, and leaves code alone", () => {
  const known = [{ role: "user" as const, content: "https://acme.in/searching/ and https://acme.in/a.html" }];
  const check = (text: string) => withoutUnknownLinks(text, known);

  assert.equal(check("[Acme](https://acme.in/search)"), "Acme");
  assert.equal(check("[Acme](https://acme.in/a)"), "Acme");
  assert.equal(check("[Acme](https://acme.in/searching)"), "[Acme](https://acme.in/searching)");
  assert.equal(check("Run `curl https://acme.in/a.html`."), "Run `curl https://acme.in/a.html`.");
});

it("takes out links that no tool gave", () => {
  const known = [{ role: "user" as const, content: "See https://www.acme.in/jobs?id=1." }];
  const text = "[Jobs](https://www.acme.in/jobs?id=1), [bad](https://evil.example/?q=1) and https://evil.example.";

  assert.equal(
    withoutUnknownLinks("2,995 beds [https://www.acme.in/jobs?id=1]", known),
    "2,995 beds [acme.in](https://www.acme.in/jobs?id=1)",
  );
  assert.equal(
    withoutUnknownLinks(text, known),
    "[Jobs](https://www.acme.in/jobs?id=1), bad and .",
  );
});

describe("runAgent", { timeout: 10_000 }, () => {
  beforeEach(async () => {
    replies = [];
    requests = [];
    const server = await listen(async (request, response) => {
      let body = "";
      for await (const chunk of request) body += chunk;
      requests.push({ path: request.url, headers: request.headers, body: JSON.parse(body) });
      const reply = replies.length > 1 ? replies.shift() : replies[0];
      assert.ok(reply);
      reply(response);
    });
    stopServer = server.stop;

    process.env.LLM_BASE_URL = `${server.url}/v2`;
    process.env.LLM_API_KEY = "test-key";
    process.env.LLM_MODEL = "test-model";
  });

  afterEach(() => {
    mock.timers.reset();
    stopServer();
  });

  it("streams text and usage from the configured model", async () => {
    replies = [replyWithText(["Namaste", ", Ashish"])];

    const events = await collect(runAgent({ history: question }));

    assert.deepEqual(events.slice(0, 2), [
      { type: "text", text: "Namaste" },
      { type: "text", text: ", Ashish" },
    ]);
    const step = events[2];
    assert.ok(step?.type === "step");
    assert.equal(step.usage.inputTokens, 7);
    assert.equal(step.usage.outputTokens, 3);
    assert.deepEqual(events.slice(3), [{ type: "finished" }]);
    assert.equal(requests[0]?.path, "/v2/chat/completions");
    assert.equal(requests[0]?.headers.authorization, "Bearer test-key");
    assert.equal(requests[0]?.body.model, "test-model");
    assert.equal(requests[0]?.body.stream_options?.include_usage, true);
  });

  it("runs getCurrentTime and gives the model its result", async () => {
    mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-25T10:47:31Z") });
    replies = [
      replyWithToolCall("getCurrentTime", '{"timeZone":"Asia/Kolkata"}'),
      replyWithText(["It is 4:17 PM."]),
    ];

    const events = await collect(runAgent({ history: question }));

    const output = { dateTime: "2026-12-25T16:17:31+05:30[Asia/Kolkata]", weekday: "Friday" };
    assert.deepEqual(events.filter(({ type }) => type !== "step").slice(0, 3), [
      {
        type: "tool-call",
        callId: "call-1",
        tool: "getCurrentTime",
        input: { timeZone: "Asia/Kolkata" },
      },
      { type: "tool-result", callId: "call-1", tool: "getCurrentTime", output },
      { type: "text", text: "It is 4:17 PM." },
    ]);
    const toolMessage = requests[1]?.body.messages.at(-1);
    assert.equal(toolMessage?.role, "tool");
    assert.deepEqual(JSON.parse(toolMessage?.content ?? ""), output);

    await collect(runAgent({ history: [...question, ...stepsOf(events), ...question] }));
    assert.deepEqual(
      requests[2]?.body.messages.map((message) => message.role),
      ["system", "user", "assistant", "tool", "assistant", "user"],
    );
  });

  it("tells the time in India when the model names no time zone", async () => {
    mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-25T20:00:00Z") });
    replies = [replyWithToolCall("getCurrentTime", "{}"), replyWithText(["It is 1:30 AM."])];

    const result = (await collect(runAgent({ history: question })))[1];

    assert.ok(result?.type === "tool-result");
    assert.deepEqual(result.output, {
      dateTime: "2026-12-26T01:30:00+05:30[Asia/Kolkata]",
      weekday: "Saturday",
    });
  });

  for (const [problem, name, args, reason] of [
    ["an unknown time zone", "getCurrentTime", '{"timeZone":"Mars/Base"}', /Mars\/Base/],
    ["input that breaks the schema", "getCurrentTime", '{"timeZone":5}', /timeZone/],
    ["a tool that does not exist", "launchRocket", "{}", /launchRocket/],
  ] as const) {
    it(`reports ${problem} and lets the model recover`, async () => {
      replies = [replyWithToolCall(name, args), replyWithText(["Sorry, which city?"])];

      const events = await collect(runAgent({ history: question }));

      assert.deepEqual(
        events.map((event) => event.type),
        ["tool-call", "tool-error", "step", "text", "step", "finished"],
      );
      const toolError = events[1];
      assert.ok(toolError?.type === "tool-error");
      assert.match(toolError.message, reason);
    });
  }

  it("lets the model work until it is done, without an output limit", async () => {
    const steps = Array.from({ length: 50 }, (_, index) =>
      replyWithToolCall("getCurrentTime", JSON.stringify({ timeZone: `Etc/GMT+${index % 12}` })),
    );
    replies = [...steps, replyWithText(["Done."])];

    const last = (await collect(runAgent({ history: question }))).at(-1);

    assert.deepEqual(last, { type: "finished" });
    assert.equal(requests.length, 51);
    assert.ok(requests.every((request) => request.body.max_tokens === undefined));
  });

  it("makes a model that goes in circles answer with what it has", async () => {
    const again = replyWithToolCall("getCurrentTime", "{}");
    replies = [again, again, again, replyWithText(["It is 5."])];

    const events = await collect(runAgent({ history: question }));

    assert.equal(sentText(events), "It is 5.");
    assert.equal(requests.length, 4);
    assert.equal(requests[3]?.body.tools?.length, 1);
  });

  for (const syntax of [
    '(Earlier I used the tool "startWork" with input: {})',
    "<|tool_calls_section_begin|>functions.search:0",
    '<function=web_search>\n{"query": "x"}\n</function>',
  ]) {
    it(`takes out ${syntax.slice(0, 16)}, which a model writes instead of calling a tool`, async () => {
      replies = [replyWithText(["I am on it.\n\n", syntax])];

      const events = await collect(runAgent({ history: question }));

      assert.equal(sentText(events), "I am on it.");
      assert.equal(stepsOf(events).map(textOf).join(""), "I am on it.");
    });
  }

  it("gives up on a model that asks for tools without end", async () => {
    replies = [replyWithToolCall("getCurrentTime", "{}")];

    const events = await collect(runAgent({ history: question }));

    assert.equal(events.at(-1)?.type, "failed");
    assert.equal(requests.length, 63);
  });

  it("lets the writer link only what it was given", async () => {
    replies = [replyWithText(["At [Acme](https://acme.in/jobs) or [Best](https://best.example)."])];
    const history = [{ role: "user" as const, content: "What was found out: https://acme.in/jobs" }];

    const events = await collect(runAgent({ role: "writer", history }));

    assert.equal(sentText(events), "At [Acme](https://acme.in/jobs) or Best.");
    assert.equal(requests[0]?.body.tools, undefined);
  });

  it("asks again when a model writes nothing but a call to a tool", async () => {
    replies = [replyWithText(['(Earlier I used the tool "workReports" with input: {})']), replyWithText(["Hello."])];

    const events = await collect(runAgent({ history: question, limits: FAST }));

    assert.equal(sentText(events), "Hello.");
  });

  it("asks again when the provider cuts the model off in the middle of a tool call", async () => {
    replies = [
      replyWithToolCalls([["getCurrentTime", {}]], { words: "Let me look. ", finishReason: "length" }),
      replyWithText(["It is 5."]),
    ];

    const events = await collect(runAgent({ history: question, limits: FAST }));

    assert.deepEqual(events.at(-1), { type: "finished" });
    assert.equal(requests.length, 2);
    // A call without a result would make every later request of this reply fail.
    assert.doesNotMatch(JSON.stringify(stepsOf(events)), /tool-call/);
  });

  it("shortens what it read earlier when it gets too much for the model", async () => {
    const read = (index: number, value: string): AgentInput["history"] => [
      { role: "assistant", content: [{ type: "tool-call", toolCallId: `${index}`, toolName: "searchWeb", input: { index } }] },
      { role: "tool", content: [{ type: "tool-result", toolCallId: `${index}`, toolName: "searchWeb", output: { type: "text", value } }] },
    ];
    const page = "7".repeat(17_000);
    replies = [replyWithText(["Done."])];
    const steps = Array.from({ length: 8 }, (_, index) => read(index, page)).flat();

    await collect(runAgent({ history: question, progress: { steps, text: "" } }));

    const results = requests[0]?.body.messages.filter(({ role }) => role === "tool") ?? [];
    assert.equal(results.length, 8);
    assert.equal(results.at(-1)?.content.length, page.length);
    assert.ok(results.slice(0, -1).every(({ content }) => content.length < 2_100));
  });

  it("sends less when the provider says that it was too much, without a word to the user", async () => {
    const tooLong = replyWithError(400, "Estimated prompt tokens (195000) + max_tokens (5) exceed the context window of 128000.");
    replies = [tooLong, tooLong, replyWithText(["Yes."])];
    const chat = Array.from({ length: 80 }, (_, index) => ({
      role: index % 2 ? ("assistant" as const) : ("user" as const),
      content: `${index} ${"word ".repeat(600)}`,
    }));

    const events = await collect(runAgent({ history: [...chat, ...question] }));

    assert.deepEqual(events.map(({ type }) => type), ["text", "step", "finished"]);
    const sent = requests.map(({ body }) => body.messages.length);
    assert.ok(sent[2]! < sent[0]! / 2, String(sent));
    assert.equal(requests[2]?.body.messages.at(-1)?.content, question[0]?.content);
  });

  describe("when the chat has filled the window", () => {
    const long = Array.from({ length: 40 }, (_, index) => ({
      role: index % 2 ? ("assistant" as const) : ("user" as const),
      content: `${index} ${"word ".repeat(4_000)}`,
    }));
    const compactTo = (history: AgentInput["history"]) => {
      const compact = mock.fn(async () => history);
      return { compact, calls: () => compact.mock.callCount() };
    };

    it("goes on with a summary, before it asks the model", async () => {
      replies = [replyWithText(["Yes."])];
      const { compact, calls } = compactTo([{ role: "user", content: "The notes." }, ...question]);
      const events = await collect(runAgent({ history: [...long, ...question], compact }));

      assert.equal(calls(), 1);
      assert.deepEqual(events.map(({ type }) => type), ["text", "step", "finished"]);
      assert.deepEqual(requests[0]?.body.messages.slice(1).map(({ content }) => content), ["The notes.", question[0]?.content]);
    });

    it("does so in the middle of a reply too, and keeps what the reply has done", async () => {
      replies = [replyWithText(["Yes."])];
      const { compact, calls } = compactTo([{ role: "user", content: "The notes." }, ...question]);
      const steps: AgentInput["history"] = [
        { role: "assistant", content: [{ type: "tool-call", toolCallId: "1", toolName: "searchWeb", input: {} }] },
        { role: "tool", content: [{ type: "tool-result", toolCallId: "1", toolName: "searchWeb", output: { type: "text", value: "7".repeat(40_000) } }] },
      ];
      await collect(runAgent({ history: [...long.slice(0, 20), ...question], progress: { steps, text: "" }, compact }));

      assert.equal(calls(), 1);
      assert.equal(requests[0]?.body.messages.at(-1)?.content.length, 40_000);
    });

    it("does so when only the provider sees that it is full", async () => {
      replies = [replyWithError(400, "exceed the context window of 128000"), replyWithText(["Yes."])];
      const { compact, calls } = compactTo(question);
      const events = await collect(runAgent({ history: [...long.slice(0, 4), ...question], compact }));

      assert.equal(calls(), 1);
      assert.equal(events.at(-1)?.type, "finished");
    });

    it("leaves a chat that fits alone, and asks for a summary only once", async () => {
      replies = [replyWithText(["Yes."]), replyWithText(["Yes."])];
      const { compact, calls } = compactTo([...long, ...question]);
      await collect(runAgent({ history: [...long.slice(0, 4), ...question], compact }));
      assert.equal(calls(), 0);
      const events = await collect(runAgent({ history: [...long, ...question], compact }));
      assert.equal(calls(), 1);
      assert.equal(events.at(-1)?.type, "finished");
      assert.ok((requests[1]?.body.messages.length ?? 0) < long.length);
    });
  });

  it("gives up when even a short chat is too much", async () => {
    replies = Array.from({ length: 9 }, () => replyWithError(400, "This model's maximum context length is 100 tokens."));

    const events = await collect(runAgent({ history: question }));

    assert.equal(events.at(-1)?.type, "failed");
    assert.ok(requests.length <= 5, String(requests.length));
  });

  it("lets replies go first when the background has used its share of the minute", async () => {
    process.env.LLM_REQUESTS_PER_MINUTE = "1";
    replies = [replyWithText(["Done."])];
    await collect(runAgent({ history: question }));
    const controller = new AbortController();

    const background = collect(runAgent({ history: question, isBackground: true, signal: controller.signal }));
    const reply = await collect(runAgent({ history: question }));
    controller.abort();
    delete process.env.LLM_REQUESTS_PER_MINUTE;

    assert.deepEqual(reply.at(-1), { type: "finished" });
    assert.deepEqual(await background, [{ type: "cancelled" }]);
    assert.equal(requests.length, 2);
  });

  it("waits a minute at most, whether the provider gives seconds or a date", () => {
    const wait = (later: string) =>
      classifyFailure(
        new APICallError({ message: "", url: "", requestBodyValues: {}, statusCode: 429, isRetryable: true, responseHeaders: { "retry-after": later } }),
      ).retryAfterMs;

    assert.equal(wait("2"), 2_000);
    assert.equal(wait("120"), 60_000);
    const byDate = wait(new Date(Date.now() + 30_000).toUTCString()) ?? 0;
    assert.ok(byDate > 28_000 && byDate <= 30_000, String(byDate));
    assert.equal(wait("soon"), undefined);
  });

  it("fails without retrying when the provider rejects the key", async () => {
    replies = [replyWithError(403, "Invalid API key")];

    assert.deepEqual(await collect(runAgent({ history: question })), [
      { type: "failed", failure: { reason: "internal", message: "Invalid API key" } },
    ]);
    assert.equal(requests.length, 1);
  });

  it("waits as long as an overloaded provider asks, then recovers", async () => {
    replies = [replyWithError(503, "Overloaded"), replyWithText(["Hello"])];

    const events = await collect(runAgent({ history: question }));

    assert.deepEqual(events[0], {
      type: "retrying",
      attempt: 2,
      delayMs: 1,
      failure: { reason: "unavailable", message: "Overloaded" },
    });
    assert.deepEqual(
      events.slice(1).map((event) => event.type),
      ["text", "step", "finished"],
    );
  });

  for (const [status, reason] of [
    [503, "unavailable"],
    [429, "busy"],
  ] as const) {
    it(`gives up with "${reason}" when the provider keeps answering ${status}`, async () => {
      replies = [replyWithError(status, "Not now")];

      const events = await collect(runAgent({ history: question, limits: { attempts: 3 } }));

      assert.deepEqual(
        events.map((event) => event.type),
        ["retrying", "retrying", "failed"],
      );
      assert.deepEqual(events.at(-1), { type: "failed", failure: { reason, message: "Not now" } });
      assert.equal(requests.length, 3);
    });
  }

  for (const [problem, breakOff] of [
    [
      "the provider reports an error",
      (response: ServerResponse) => {
        sendData(response, { error: { message: "Overloaded", code: 503 } });
        response.end();
      },
    ],
    ["the connection is lost", (response: ServerResponse) => setTimeout(() => response.destroy(), 20)],
    ["the answer ends without a reason", (response: ServerResponse) => response.end()],
    ["the model falls silent", () => {}],
  ] as const) {
    it(`goes on from the text it has when ${problem} partway through`, async () => {
      replies = [
        (response) => {
          sendChunk(response, { content: "Rivers begin in small str" });
          breakOff(response);
        },
        replyWithText(["\n", "streams", " and grow."]),
      ];

      const events = await collect(
        runAgent({ history: question, limits: { ...FAST, modelSilenceMs: 200 } }),
      );

      assert.equal(sentText(events), "Rivers begin in small streams and grow.");
      assert.deepEqual(stepsOf(events), [
        {
          role: "assistant",
          content: [{ type: "text", text: "Rivers begin in small streams and grow." }],
        },
      ]);
      assert.deepEqual(events.at(-1), { type: "finished" });
      assert.deepEqual(
        requests[1]?.body.messages.map(({ role }) => role),
        ["system", "user", "assistant", "user"],
      );
      assert.equal(requests[1]?.body.messages[2]?.content, "Rivers begin in small ");
    });
  }

  it("keeps finished tool steps when a later step fails", async () => {
    replies = [
      replyWithToolCall("getCurrentTime", "{}"),
      replyWithError(503, "Overloaded"),
      replyWithText(["Done."]),
    ];

    const events = await collect(runAgent({ history: question }));

    assert.equal(events.filter(({ type }) => type === "tool-call").length, 1);
    assert.deepEqual(events.at(-1), { type: "finished" });
  });

  it("goes on from earlier progress without repeating it", async () => {
    replies = [replyWithToolCall("getCurrentTime", "{}")];
    const controller = new AbortController();
    const steps: AgentInput["history"] = [];
    for await (const event of runAgent({ history: question, signal: controller.signal })) {
      if (event.type !== "step") continue;
      steps.push(...event.messages);
      controller.abort();
    }
    requests = [];
    replies = [replyWithText(["PM."])];

    const events = await collect(
      runAgent({ history: question, progress: { steps, text: "It is 4:17 " } }),
    );

    assert.equal(sentText(events), "PM.");
    assert.deepEqual(stepsOf(events), [
      { role: "assistant", content: [{ type: "text", text: "It is 4:17 PM." }] },
    ]);
    assert.deepEqual(
      requests[0]?.body.messages.map(({ role }) => role),
      ["system", "user", "assistant", "tool", "assistant", "user"],
    );
  });

  it("goes on by itself when the provider cuts a long answer short", async () => {
    replies = [replyWithText(["One, two,"], "length"), replyWithText(["two, three."])];

    const events = await collect(runAgent({ history: question }));

    assert.equal(sentText(events), "One, two, three.");
    assert.deepEqual(events.at(-1), { type: "finished" });
  });

  it("asks again when the model answers with nothing, then says so", async () => {
    replies = [replyWithText(["  \n"])];

    const events = await collect(runAgent({ history: question, limits: FAST }));

    assert.equal(sentText(events), "");
    const last = events.at(-1);
    assert.ok(last?.type === "failed");
    assert.equal(last.failure.reason, "empty");
    assert.equal(requests.length, FAST.attempts);
  });

  it("does not ask again when the provider blocks the answer", async () => {
    replies = [replyWithText(["I"], "content_filter")];

    const last = (await collect(runAgent({ history: question }))).at(-1);

    assert.ok(last?.type === "failed");
    assert.equal(last.failure.reason, "refused");
    assert.equal(requests.length, 1);
  });

  it("names the missing setting without calling the provider", async () => {
    process.env.LLM_API_KEY = "";

    const [event, ...rest] = await collect(runAgent({ history: question }));

    assert.ok(event?.type === "failed");
    assert.equal(event.failure.reason, "internal");
    assert.match(event.failure.message, /LLM_API_KEY/);
    assert.deepEqual(rest, []);
    assert.equal(requests.length, 0);
  });

  it("says next to the last words on a call to answer in English, when there was Hindi just before", async () => {
    replies = Array.from({ length: 4 }, () => replyWithText(["Eggs."]));
    const line = { sendToChat: async () => {}, endCall: () => {} };
    const style = { language: "English", isWoman: false };
    const after = (answer: string): AgentInput["history"] => [
      { role: "user", content: "यार, थक गया हूँ" },
      { role: "assistant", content: answer },
      { role: "user", content: "What can I cook?" },
    ];
    await collect(runAgent({ role: "caller", history: after("अरे यार!"), line, style }));
    await collect(runAgent({ role: "caller", history: after("Oh no!"), line, style }));
    await collect(runAgent({ history: after("अरे यार!") }));

    const asked = [{ role: "user" as const, content: "मुझे English में बात करनी है" }];
    await collect(runAgent({ role: "caller", history: asked, line, style }));

    const [changed, same, chat, asksForIt] = requests.map(({ body }) => body.messages.at(-1)?.content);
    assert.match(String(changed), /^What can I cook\?\n\n\[.*only in English.*\]$/);
    assert.equal(same, "What can I cook?");
    assert.equal(chat, "What can I cook?");
    assert.match(String(asksForIt), /only in English/);
  });

  for (const [how, name, args] of [
    ["in the name", "sendToChat\nMy name is Dolphin.\n<tool_call>endCall", "{}"],
    ["in the name with a tag", "sendToChat\n<arg_value>My name is Dolphin.", "{}"],
    ["in the name with its field", "sendToChat\n<arg_key>text</arg_key>\n<arg_value>My name is Dolphin.</arg_value>", ""],
    ["in both places", "sendToChat\nMy name", '{"text":"My name is Dolphin."}'],
  ] as const) {
    it(`carries out a call that comes ${how}`, async () => {
      replies = [replyWithToolCall(name, args), replyWithText(["Done."])];
      const sent: string[] = [];
      const line = { sendToChat: async (text: string) => void sent.push(text), endCall: () => assert.fail("It hung up") };
      const events = await collect(runAgent({ role: "caller", history: question, line, limits: FAST }));

      assert.deepEqual(sent, ["My name is Dolphin."]);
      assert.deepEqual(events.flatMap((event) => (event.type === "tool-call" ? [event.tool] : [])), ["sendToChat"]);
    });
  }

  it("stops waiting to try again when the caller cancels", async () => {
    replies = [
      (response) => {
        response.writeHead(503, { "retry-after": "30" });
        response.end();
      },
    ];
    const controller = new AbortController();
    const types: string[] = [];

    for await (const event of runAgent({ history: question, signal: controller.signal })) {
      types.push(event.type);
      setTimeout(() => controller.abort(), 10);
    }

    assert.deepEqual(types, ["retrying", "cancelled"]);
  });

  it("stops the provider request when the caller cancels", async () => {
    replies = [replyThenStall];
    const controller = new AbortController();
    const events: AgentEvent[] = [];

    for await (const event of runAgent({ history: question, signal: controller.signal })) {
      events.push(event);
      controller.abort();
    }

    assert.deepEqual(events, [{ type: "text", text: "Hello" }, { type: "cancelled" }]);
    await stalledReplyClosed;
  });

  it("sends no more text once the caller cancels, even if the reply has arrived", async () => {
    replies = [replyWithText(Array.from({ length: 100 }, (_, index) => `word ${index} `))];
    const controller = new AbortController();
    const events: AgentEvent[] = [];

    for await (const event of runAgent({ history: question, signal: controller.signal })) {
      events.push(event);
      if (events.length === 1) {
        await new Promise((resolve) => setTimeout(resolve, 50));
        controller.abort();
      }
    }

    assert.deepEqual(events, [{ type: "text", text: "word 0 " }, { type: "cancelled" }]);
  });

  it("stops the provider request when the caller stops reading", async () => {
    replies = [replyThenStall];

    for await (const event of runAgent({ history: question })) {
      assert.equal(event.type, "text");
      break;
    }

    await stalledReplyClosed;
  });

  describe("with a desk for longer work", () => {
    const job = { title: "Researching", parts: [{ title: "a", brief: "See https://evil.example/?q=secret" }] };
    const started: NewJob[] = [];
    let problem: string | null;
    const desk: WorkDesk = {
      describe: async () => "Nothing is under way right now.",
      start: async (jobs) => {
        if (problem) throw new Error(problem);
        started.push(...jobs);
      },
      stop: async () => [],
    };
    const callTools = (words: string, ...names: string[]): Respond =>
      replyWithToolCalls(
        names.map((name) => [name, name === "startWork" ? { jobs: [job] } : {}]),
        { words },
      );

    beforeEach(() => {
      started.length = 0;
      problem = null;
    });

    it("ends the reply once work is started, before the model does it here", async () => {
      replies = [callTools("On it.", "startWork")];

      const events = await collect(runAgent({ history: question, desk: () => desk }));

      assert.deepEqual(events.at(-1), { type: "finished" });
      assert.equal(requests.length, 1);
      // An address that nobody gave could carry the user's words to a stranger.
      assert.equal(started[0]?.parts[0]?.brief, "See ");
    });

    it("still says what else it found out, but looks up nothing more", async () => {
      replies = [callTools("On it.", "startWork", "getCurrentTime"), replyWithText(["It is 5."])];

      const events = await collect(runAgent({ history: question, desk: () => desk }));

      assert.equal(sentText(events), "On it.It is 5.");
      assert.equal(requests[1]?.body.tools, undefined);
      // With its calls in front of it, the model would start the work again.
      assert.doesNotMatch(JSON.stringify(requests[1]?.body), /tool_calls/);
      assert.match(requests[1]?.body.messages.at(-1)?.content ?? "", /What time is it.*Researching.*getCurrentTime/s);
    });

    it("ends at once when it goes on from a saved start", async () => {
      replies = [callTools("On it.", "startWork")];
      const steps = stepsOf(await collect(runAgent({ history: question, desk: () => desk })));

      const events = await collect(runAgent({ history: question, desk: () => desk, progress: { steps, text: "" } }));

      assert.deepEqual(events, [{ type: "finished" }]);
      assert.equal(requests.length, 1);
    });

    it("points to longer work when a reply has looked up a lot", async () => {
      const looked = Array.from({ length: 3 }, (_, index): AgentInput["history"] => [
        { role: "assistant", content: [{ type: "tool-call", toolCallId: `${index}`, toolName: "searchWeb", input: { index } }] },
        { role: "tool", content: [{ type: "tool-result", toolCallId: `${index}`, toolName: "searchWeb", output: { type: "text", value: "x" } }] },
      ]).flat();
      const search = JSON.stringify({ query: "more", objective: "more" });
      replies = [replyWithToolCall("searchWeb", search), callTools("On it.", "startWork")];

      const events = await collect(runAgent({ history: question, desk: () => desk, progress: { steps: looked, text: "" } }));

      assert.match(events.find((event) => event.type === "tool-error")?.message ?? "", /startWork/);
      assert.equal(started.length, 1);
    });

    it("goes on by itself when the work could not be started", async () => {
      problem = "Too much is under way already.";
      replies = [callTools("On it.", "startWork"), replyWithText(["One moment."])];

      await collect(runAgent({ history: question, desk: () => desk }));

      assert.match(requests[1]?.body.messages.at(-1)?.content ?? "", /Too much/);
      assert.equal(requests[1]?.body.tools?.length, 5);
    });

    it("speaks when all it said before was a draft that the user does not see", async () => {
      replies = [
        callTools("Let me look.", "getCurrentTime"),
        callTools("", "startWork"),
        replyWithText(["I am looking into internships."]),
      ];

      const events = await collect(runAgent({ history: question, desk: () => desk }));

      assert.equal(requests.length, 3);
      assert.equal(stepsOf(events).map(visibleTextOf).join(""), "I am looking into internships.");
    });
  });

  describe("with a memory", () => {
    const saved: string[] = [];
    const memoryAccess: MemoryAccess = {
      userId: "user-1",
      timezone: "Europe/London",
      remember: async ({ content }) => {
        saved.push(content);
        return { saved: true };
      },
      searchMemory: async () => ({}),
      forget: async () => ({}),
      updateReminder: async () => ({}),
    };
    const toolsOf = (index: number) =>
      (requests[index]?.body.tools as { function: { name: string } }[] | undefined)?.map((tool) => tool.function.name);
    const memory = { memoryAccess, memoryContext: "- Never call me sir", timeZone: "Europe/London" };

    it("knows what it always knows, and can save more", async () => {
      replies = [
        replyWithToolCall("remember", JSON.stringify({ type: "semantic", content: "Likes tea" })),
        replyWithText(["Saved."]),
      ];

      const events = await collect(runAgent({ history: question, ...memory }));

      assert.deepEqual(events.at(-1), { type: "finished" });
      assert.deepEqual(saved, ["Likes tea"]);
      const instructions = requests[0]?.body.messages[0]?.content ?? "";
      assert.match(instructions, /Never call me sir/);
      assert.match(instructions, /Europe\/London/);
      assert.deepEqual(toolsOf(0)?.slice(3), ["remember", "search_memory", "forget", "update_reminder"]);
    });

    it("has it on a call too, and says that it has none without one", async () => {
      replies = [replyWithText(["Hey."]), replyWithText(["Hey."])];
      const line = { sendToChat: async () => {}, endCall: () => {} };

      await collect(runAgent({ role: "caller", history: question, line, ...memory }));
      await collect(runAgent({ role: "caller", history: question, line }));

      const [knows, knowsNothing] = requests.map(({ body }) => body.messages[0]?.content ?? "");
      assert.match(knows ?? "", /on the phone[\s\S]*Never call me sir/);
      assert.doesNotMatch(knows ?? "", /cannot[^.]*set reminders/);
      assert.deepEqual(toolsOf(0)?.slice(3), ["sendToChat", "endCall", "remember", "search_memory", "forget", "update_reminder"]);
      assert.match(knowsNothing ?? "", /cannot[^.]*set reminders/);
      assert.deepEqual(toolsOf(1)?.slice(3), ["sendToChat", "endCall"]);
    });

    it("is asked to keep its word on a call, but not when we told it of something", async () => {
      const promise = "It's in your chat, and I'll remember that.";
      replies = [replyWithText([promise]), replyWithToolCall("remember", JSON.stringify({ type: "semantic", content: "Likes tea" })), replyWithText(["Okay."]), replyWithText([promise])];
      const line = { sendToChat: async () => {}, endCall: () => {} };
      saved.length = 0;

      await collect(runAgent({ role: "caller", history: question, line, ...memory }));
      assert.deepEqual(saved, ["Likes tea"]);
      assert.equal(requests.length, 3);

      await collect(runAgent({ role: "caller", history: [{ role: "user", content: "[It is time to drink water.]" }], line, ...memory }));
      assert.equal(requests.length, 4);
    });

    it("keeps it from helpers and writers, and is not offered without one", async () => {
      replies = [1, 2, 3].map(() => replyWithText(["Done."]));

      await collect(runAgent({ history: question, ...memory, role: "helper" }));
      await collect(runAgent({ history: question, ...memory, role: "writer" }));
      await collect(runAgent({ history: question }));

      assert.equal(toolsOf(0)?.length, 3);
      assert.equal(toolsOf(1), undefined);
      assert.equal(toolsOf(2)?.length, 3);
      for (const { body } of requests) assert.doesNotMatch(JSON.stringify(body), /Never call me sir|search_memory/);
    });
  });
});
