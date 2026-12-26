import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";

import type { ModelMessage } from "ai";

import type { AgentEvent, SpeakingStyle } from "../agent-core/index.ts";
import { Conversation, type EndReason } from "./conversation.ts";
import type { Heard } from "./sarvam.ts";

/** One second of sound for each sentence, in the format of the voice. */
const SECOND = Buffer.alloc(48_000);
const usage = {} as Extract<AgentEvent, { type: "step" }>["usage"];

const VOICE = { speaker: "shubh", isWoman: false, pace: 1 };

/**
 * The voice and the ears of Sarvam, the model and the app, all played by the test. Dolphin begins with the
 * first of its replies, unless `said` is empty, because then it says hello.
 */
function call({ replies = [] as AgentEvent[][], isBusy = false, said = [{ role: "user", content: "Hi" }], sound = SECOND, toolMs = 0 }: { replies?: AgentEvent[][]; isBusy?: boolean; said?: ModelMessage[]; sound?: Buffer; toolMs?: number } = {}) {
  const log: string[] = [];
  const asked: ModelMessage[][] = [];
  const styles: SpeakingStyle[] = [];
  const speakers: string[] = [];
  const ends: EndReason[] = [];
  let voices = 0;
  /** A line that is open, but says nothing. */
  let isDumb = false;
  let hear = (_heard: Heard) => {};
  let loseVoice = () => {};
  const conversation = new Conversation(
    {
      phone: {
        show: (state) => log.push(state),
        play: () => log.push("sound"),
        hold: () => log.push("hold"),
        goOn: () => log.push("goOn"),
        drop: () => log.push("drop"),
        caption: () => {},
      },
      openEars: (onHeard) => {
        hear = onHeard;
        return { hear: () => {}, close: () => {} };
      },
      openMouth: ({ speaker }, onSound, onSaid, onLost) => {
        voices += 1;
        speakers.push(speaker);
        let isOpen = true;
        loseVoice = () => {
          isOpen = false;
          onLost("test");
        };
        return {
          say: (text) => {
            log.push(`says ${text}`);
            // It takes a moment, as the real one does.
            setTimeout(() => {
              if (!isOpen || isDumb) return;
              onSound(sound);
              onSaid();
            }, 10);
          },
          close: () => (isOpen = false),
        };
      },
      think: async function* (history, style) {
        asked.push(history);
        styles.push(style);
        for (const event of replies.shift() ?? answer("Okay.")) {
          yield event;
          if (event.type === "tool-call" && toolMs > 0) await new Promise((resolve) => setTimeout(resolve, toolMs));
        }
      },
      isBusy: () => isBusy,
      onChange: () => {},
      onOver: (reason) => ends.push(reason),
      warn: () => {},
    },
    VOICE,
    said,
  );
  return { conversation, log, asked, styles, speakers, ends, voices: () => voices, hear: (...all: Heard[]) => all.forEach((heard) => hear(heard)), loseVoice: () => loseVoice(), setDumb: (next: boolean) => (isDumb = next) };
}

function answer(text: string): AgentEvent[] {
  return [
    { type: "text", text },
    { type: "step", messages: [{ role: "assistant", content: text }], usage },
    { type: "finished" },
  ];
}

const say = (text: string): Heard[] => [{ type: "started" }, { type: "words", text }, { type: "stopped" }, { type: "said", text }];

/** Lets time pass, and what waits for it happen. */
async function pass(ms: number) {
  for (let gone = 0; gone < ms; gone += 10) {
    mock.timers.tick(10);
    for (let turns = 0; turns < 12; turns += 1) await Promise.resolve();
  }
}
const last = (messages: ModelMessage[] = []) => messages.at(-1)?.content;

describe("Conversation", () => {
  beforeEach(() => mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] }));
  afterEach(() => mock.timers.reset());

  it("says hello first, in English, then listens, and answers what the user says", async () => {
    const { conversation, log, asked, hear } = call({ said: [], replies: [answer("Pasta. It is quick.")] });
    conversation.start();
    await pass(1_500);
    assert.match(log[0] ?? "", /^says (?:Hey|Hi)\b/);
    assert.deepEqual(log.slice(1, 3), ["speaking", "sound"]);
    assert.equal(log.at(-1), "listening");
    log.length = 0;

    hear(...say("What should I cook?"));
    await pass(3_000);
    assert.equal(last(asked[0]), "What should I cook?");
    assert.deepEqual(log, ["thinking", "says Pasta.", "says It is quick.", "speaking", "sound", "sound", "listening"]);
    assert.equal(last(conversation.said), "Pasta. It is quick.");
  });

  it("goes quiet at once when the user speaks, and remembers only what they heard", async () => {
    const { conversation, log, asked, hear, voices } = call({ replies: [answer("One two three four. Five six seven eight. Nine ten.")] });
    conversation.start();
    await pass(1_300);
    log.length = 0;
    hear({ type: "started" });
    assert.deepEqual(log, ["hold"]);
    hear({ type: "words", text: "wait" });
    assert.deepEqual(log, ["hold", "drop", "listening"]);
    assert.equal(voices(), 2);
    const heard = String(last(conversation.said));
    assert.ok(heard.startsWith("One two") && heard.endsWith("…") && !heard.includes("Nine"), heard);

    hear({ type: "stopped" }, { type: "said", text: "Wait, say that again." });
    await pass(500);
    assert.equal(last(asked[1]), "Wait, say that again.");
  });

  it("speaks as the user does, and as a woman when it has the voice of one", async () => {
    const { conversation, styles, speakers, hear } = call({ said: [], replies: [] });
    conversation.start();
    await pass(1_500);
    for (const said of ["What's up?", "यार, मुझे भूख लगी है।", "Okay.", "Talk to me in English please."]) {
      hear(...say(said));
      await pass(2_500);
    }
    assert.deepEqual(styles.map(({ language }) => language), ["English", "Hindi", "Hindi", "English"]);
    conversation.setVoice({ speaker: "ishita", isWoman: true, pace: 1 });
    await pass(1_500);
    hear(...say("Nice."), ...say("What's the time?"));
    await pass(1_500);
    assert.equal(styles.at(-1)?.isWoman, true);
    assert.equal(speakers.at(-1), "ishita");
  });

  it("lets the user hear a new voice at once, also in the middle of a sentence", async () => {
    const { conversation, log } = call({ replies: [answer("One two three four. Five six seven eight.")] });
    conversation.start();
    await pass(500);
    log.length = 0;
    conversation.setVoice({ speaker: "ishita", isWoman: true, pace: 1.15 });
    await pass(1_500);
    assert.deepEqual(log, ["drop", "listening", "says So, how do I sound now?", "speaking", "sound", "listening"]);
  });

  it("does not end like a helpdesk", async () => {
    const { conversation, log } = call({ replies: [answer("Done, it is in your chat. Anything else you need?")] });
    conversation.start();
    await pass(2_500);
    assert.deepEqual(log.filter((line) => line.startsWith("says")), ["says Done, it is in your chat."]);
    assert.equal(last(conversation.said), "Done, it is in your chat.");
  });

  it("goes quiet when the user taps", async () => {
    const { conversation, log } = call({ replies: [answer("One two three four. Five six seven eight.")] });
    conversation.start();
    await pass(500);
    conversation.interrupt();
    assert.deepEqual(log.slice(-2), ["drop", "listening"]);
    assert.match(String(last(conversation.said)), /^One.*…$/);
  });

  it("goes on after a cough, and after a sign of listening", async () => {
    for (const noise of [[{ type: "started" }, { type: "stopped" }, { type: "said", text: "" }], say("हम्म")] as Heard[][]) {
      const { conversation, log, asked, hear } = call({ replies: [answer("A long story. With two parts.")] });
      conversation.start();
      await pass(500);
      log.length = 0;
      hear(...noise);
      assert.deepEqual(log, ["hold", "goOn"]);
      await pass(3_000);
      assert.equal(asked.length, 1);
      assert.equal(last(conversation.said), "A long story. With two parts.");
    }
  });

  it("goes on by itself when a noise does not end", async () => {
    const { conversation, log, hear } = call({ replies: [answer("A long story. With two parts.")] });
    conversation.start();
    await pass(500);
    log.length = 0;
    hear({ type: "started" });
    await pass(1_600);
    assert.deepEqual(log, ["hold", "goOn"]);
  });

  it("takes a yes for an answer when its question is nearly over", async () => {
    const { conversation, asked, hear } = call({ replies: [answer("Shall I look it up?")] });
    conversation.start();
    await pass(300);
    hear(...say("haan"));
    await pass(1_500);
    assert.deepEqual(asked[1]?.slice(-2).map(({ content }) => content), ["Shall I look it up?", "haan"]);
  });

  it("joins what the user adds before Dolphin made a sound", async () => {
    const never: AgentEvent[] = [];
    const { conversation, asked, hear } = call({ replies: [answer("Hey."), never] });
    conversation.start();
    await pass(1_500);
    hear(...say("Find me a hotel."));
    await pass(160);
    hear(...say("In Jaipur, for two nights."));
    await pass(500);
    assert.equal(last(asked.at(-1)), "Find me a hotel. In Jaipur, for two nights.");
  });

  it("waits when the words sound unfinished", async () => {
    const { conversation, asked, hear } = call({ replies: [answer("Hey.")] });
    conversation.start();
    await pass(1_500);
    hear(...say("I want to go to Goa and"));
    await pass(900);
    assert.equal(asked.length, 1);
    hear(...say("then to Hampi."));
    await pass(500);
    assert.equal(last(asked[1]), "I want to go to Goa and then to Hampi.");
  });

  it("fills a silence while it looks something up", async () => {
    const { conversation, log } = call({
      replies: [[{ type: "tool-call", callId: "1", tool: "searchWeb", input: {} }, ...answer("It is sunny.")]],
      said: [{ role: "user", content: "Hi" }, { role: "assistant", content: "Hey!" }],
    });
    conversation.start();
    conversation.tell({ event: "[Look it up.]" });
    await pass(4_000);
    assert.equal(log.filter((line) => line.startsWith("says")).at(-1), "says It is sunny.");
    assert.equal(log.filter((line) => line.startsWith("says")).length, 2);
  });

  it("says something soon when a tool takes long and nothing was said yet, and not twice", async () => {
    const search: AgentEvent = { type: "tool-call", callId: "1", tool: "search_memory", input: {} };
    const quick = call({ replies: [[search, ...answer("In March.")]], toolMs: 400 });
    quick.conversation.start();
    await pass(3_000);
    assert.deepEqual(quick.log.filter((line) => line.startsWith("says")), ["says In March."]);

    const slow = call({ replies: [[search, ...answer("In March.")]], toolMs: 4_000 });
    slow.conversation.start();
    await pass(2_000);
    assert.equal(slow.log.filter((line) => line.startsWith("says")).length, 1);
    await pass(4_000);
    assert.equal(slow.log.filter((line) => line.startsWith("says")).length, 2);
  });

  it("hangs up after its goodbye when the user asked for it", async () => {
    const { conversation, ends } = call({ replies: [answer("Bye now!")] });
    conversation.start();
    conversation.hangUp();
    await pass(500);
    assert.deepEqual(ends, []);
    await pass(1_000);
    assert.deepEqual(ends, ["goodbye"]);
    assert.equal(conversation.said.filter(({ content }) => content === "Bye now!").length, 1);
  });

  it("hangs up when both have said goodbye, even if the model does not", async () => {
    const { conversation, ends, hear } = call({ said: [], replies: [answer("ठीक है, bye! आराम करो।")] });
    conversation.start();
    await pass(1_500);
    hear(...say("अच्छा, अब call रखता हूँ, bye."));
    await pass(6_000);
    assert.deepEqual(ends, ["goodbye"]);
  });

  it("asks once when nobody speaks, and then hangs up", async () => {
    const { conversation, log, ends } = call();
    conversation.start();
    await pass(33_000);
    assert.ok(log.includes("says Hello? You still there?"));
    await pass(35_000);
    assert.deepEqual(ends, ["silence"]);
  });

  it("is patient while something is under way, or the user is muted", async () => {
    for (const isMuted of [true, false]) {
      const { conversation, log } = call({ isBusy: !isMuted });
      conversation.start();
      conversation.setMuted(isMuted);
      await pass(60_000);
      assert.ok(!log.includes("says Hello? You still there?"));
      conversation.close();
    }
  });

  it("brings up news only when nobody speaks", async () => {
    const { conversation, asked, hear } = call({ replies: [answer("Hey."), answer("Sure."), answer("Your plan is ready.")] });
    conversation.start();
    await pass(1_500);
    hear({ type: "started" }, { type: "words", text: "by the way" });
    conversation.tell({ event: "[The plan is done.]" });
    await pass(3_000);
    assert.equal(asked.length, 1);
    hear({ type: "stopped" }, { type: "said", text: "By the way, thanks." });
    await pass(4_000);
    assert.deepEqual(asked.slice(1).map(last), ["By the way, thanks.", "[The plan is done.]"]);
  });

  it("says that something went wrong, and stays on the line", async () => {
    const { conversation, log, ends } = call({
      replies: [answer("Hey."), [{ type: "failed", failure: { reason: "unavailable", message: "test" } }]],
    });
    conversation.start();
    await pass(1_500);
    conversation.tell({ event: "[Go on.]" });
    await pass(3_000);
    assert.ok(log.some((line) => line.startsWith("says Sorry")));
    assert.equal(log.at(-1), "listening");
    assert.deepEqual(ends, []);
  });

  it("says a sentence again when the voice broke off, but gives up on one that keeps breaking", async () => {
    const { conversation, log, ends, loseVoice } = call({ replies: [answer("Hey you!")] });
    conversation.start();
    await Promise.resolve();
    for (let turns = 0; turns < 12; turns += 1) await Promise.resolve();
    loseVoice();
    await pass(1_500);
    assert.deepEqual(log.filter((line) => line.startsWith("says")), ["says Hey you!", "says Hey you!"]);
    assert.equal(log.at(-1), "listening");
    // An outage of some seconds is waited out, with longer and longer pauses.
    for (const wait of [500, 1_000, 2_000, 4_000]) {
      loseVoice();
      await pass(wait);
      assert.deepEqual(ends, []);
    }
    loseVoice();
    assert.deepEqual(ends, ["trouble"]);
  });

  it("hangs up on a voice that says nothing, and says it with another", async () => {
    const { conversation, log, setDumb } = call({ replies: [answer("Hey you!")] });
    setDumb(true);
    conversation.start();
    await pass(5_900);
    setDumb(false);
    await pass(2_000);
    assert.deepEqual(log.slice(-3), ["speaking", "sound", "listening"]);
  });

  it("does not wait for good when the ears hear someone and then say nothing", async () => {
    const { conversation, asked, ends, hear } = call({ replies: [answer("Hey.")] });
    conversation.start();
    await pass(1_500);
    hear({ type: "started" }, { type: "words", text: "Find me a hotel." });
    await pass(6_000);
    assert.equal(last(asked[1]), "Find me a hotel.");
    hear({ type: "started" });
    await pass(75_000);
    assert.deepEqual(ends, ["silence"]);
  });

  it("remembers all of what was heard to the end, whatever the length of the sound", async () => {
    // A third of a millisecond is left over.
    const { conversation } = call({ replies: [answer("It costs 500 rupees.")], sound: Buffer.alloc(48_016) });
    conversation.start();
    await pass(1_500);
    assert.equal(last(conversation.said), "It costs 500 rupees.");
  });

  it("answers what it was asked when its server went away", async () => {
    const { conversation, asked } = call({ said: [{ role: "user", content: "What is 2+2?" }] });
    conversation.start();
    await pass(500);
    assert.equal(last(asked[0]), "What is 2+2?");
  });

  it("does not greet again when it goes on with a call", async () => {
    const { conversation, log } = call({ said: [{ role: "user", content: "Hi" }, { role: "assistant", content: "Hey!" }] });
    conversation.start();
    await pass(1_000);
    assert.deepEqual(log, ["listening"]);
  });
});
