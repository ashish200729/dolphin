import assert from "node:assert/strict";
import { it } from "node:test";

import type { ToolResultPart } from "ai";

import { isOnlyPromised } from "./promise.ts";

const resultOf = (output: ToolResultPart["output"], toolName = "sendToChat") => ({
  type: "tool-result" as const,
  toolCallId: "1",
  toolName,
  output,
});
const says = (text: string) => isOnlyPromised([{ role: "assistant", content: text }]);

it("knows when Dolphin says that it does something and does not", () => {
  for (const text of [
    "I am searching for the coding benchmarks right now. One moment.",
    "Got them. Sending now.",
    "Done, it is in the chat.",
    "Let me check that for you.",
    "ठीक है, अभी internships ढूँढ लेता हूँ।",
    "भेज दिया, chat में आ गया।",
    "[endCall] Bye!",
    "I'll make sure to remember that you're allergic to peanuts.",
    "Got it, I'll always tell you prices in rupees from now on.",
    "Done, I've set a reminder for six.",
    "Hmm, I don't actually remember that one. Do you know when it is?",
    "I don't have anything saved about your sister.",
    "मुझे याद नहीं है।",
    "Got it. That's gone for good.",
    "Okay, I've deleted that.",
    "हो गया, हटा दिया है।",
    "ठीक है, मैं याद रखूँगी।",
    "कल सुबह याद दिला दूँगा।",
  ]) {
    assert.equal(says(text), true, text);
  }
  for (const text of ["Canberra. Everyone thinks it's Sydney.", "Ugh, that sounds rough.", "अरे वाह, बढ़िया!", "I remember that trip.", "Oh no, is your phone gone?", "When should I set the reminder for?", "Want me to set a reminder for that?", "Should I say I've deleted it?", "You set a reminder to drink water.", "I can set reminders and save things for you.", "Your reminder's set for six.", "You have a reminder at six."]) {
    assert.equal(says(text), false, text);
  }
});

it("does not mind when it was done", () => {
  const steps = [
    { role: "assistant" as const, content: "Sending it." },
    { role: "tool" as const, content: [resultOf({ type: "json", value: { status: "It is in the chat." } })] },
    { role: "assistant" as const, content: "Done, it is in the chat." },
  ];
  assert.equal(isOnlyPromised(steps), false);
});

it("does not take a call that failed or changed nothing for done", () => {
  const after = (output: ToolResultPart["output"], content: string, tool = "forget") =>
    isOnlyPromised([{ role: "tool", content: [resultOf(output, tool)] }, { role: "assistant", content }]);
  assert.equal(after({ type: "error-text", value: "No such tool" }, "Done, I sent it to the chat."), true);
  const found = { type: "json" as const, value: { deleted: false, candidates: [{ id: "1" }] } };
  assert.equal(after(found, "It's gone for good now."), true);
  // It looked, as it said, and now waits for the user.
  assert.equal(after(found, "Let me find that. I found your peanut allergy. Should I delete it?"), false);
  const time = { type: "json" as const, value: { dateTime: "2026-12-26T18:00:00+05:30" } };
  assert.equal(after(time, "Done, I'll remind you in ten minutes.", "getCurrentTime"), true);
  assert.equal(after(time, "Let me check. It is six.", "getCurrentTime"), false);
  assert.equal(after({ type: "json", value: { deleted: true } }, "It's gone for good now."), false);
});
