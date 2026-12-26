import type { ModelMessage } from "ai";

import { advance, type AgentEvent, type ReplyProgress, type SpeakingStyle } from "../agent-core/index.ts";
import { Playback } from "./playback.ts";
import { type Ears, type Heard, type Mouth, SPOKEN_RATE } from "./sarvam.ts";
import { isWordsOfUser } from "./transcript.ts";
import type { Voice } from "./voices.ts";
import {
  isMoreThanListening,
  isHelpdesk,
  languageOf,
  isGoodbye,
  languageToSpeak,
  type Line,
  lineFor,
  patienceMs,
  SentenceReader,
  toSpeech,
} from "./spoken.ts";

export type CallState = "listening" | "thinking" | "speaking";
/** `goodbye`: Dolphin hung up because the user said so. */
export type EndReason = "goodbye" | "silence" | "trouble";

/** The app at the other end of the line. */
export interface Phone {
  show: (state: CallState) => void;
  /** 24 kHz, mono, 16 bit. */
  play: (sound: Buffer) => void;
  /** Quiet for now, but keep what is not played yet. */
  hold: () => void;
  goOn: () => void;
  /** Forget what is not played yet. */
  drop: () => void;
  caption: (who: "user" | "dolphin", text: string) => void;
}

export interface Parts {
  phone: Phone;
  openEars: (onHeard: (heard: Heard) => void, onLost: (why: string) => void) => Ears;
  openMouth: (voice: Voice, onSound: (sound: Buffer) => void, onSaid: () => void, onLost: (why: string) => void) => Mouth;
  /** Writes what Dolphin says next. */
  think: (said: ModelMessage[], style: SpeakingStyle, signal: AbortSignal) => AsyncIterable<AgentEvent>;
  /** Something is under way that the user may be waiting for without a word. */
  isBusy: () => boolean;
  /** `said` has changed. */
  onChange: () => void;
  onOver: (reason: EndReason) => void;
  warn: (problem: string) => void;
  timing?: Partial<typeof TIMING>;
}

const TIMING = {
  /** Sound without words, such as a cough or a door, that keeps Dolphin quiet. */
  noiseMs: 1_500,
  /** The same once the sound is over. The words come within half a second. */
  afterNoiseMs: 700,
  /** Nobody speaks. The first time Dolphin asks, and the second time it hangs up. */
  quietMs: 30_000,
  quietWhileBusyMs: 120_000,
  quietWhileMutedMs: 180_000,
  /** Nobody likes silence on the phone. When the first words take this long, there are some for that. */
  firstWordsMs: 1_300,
  /** And others for a tool that takes this long. */
  slowToolMs: 6_000,
  /** A voice that has something to say, and says nothing for this long, is gone. */
  voiceMs: 6_000,
  /** So are the ears when they hear someone, but no words and no end of it. */
  earsMs: 5_000,
  /** A short pause before Dolphin brings something up by itself. */
  beforeNewsMs: 700,
};
/** An answer such as "yes" comes when the question is nearly over. */
const NEARLY_OVER_MS = 1_500;
/** These take seconds. The others are done at once. */
const WEB_TOOLS = ["searchWeb", "readWebPages"];
/** How long to wait before a line is opened again, the more often it broke within a minute. After that it stays closed. */
const OPEN_AGAIN_MS = [0, 500, 1_000, 2_000, 4_000];
const BREAKS_WITHIN_MS = 60_000;

/** A chat starts with the user, and a call with Dolphin. */
const PICKED_UP = "[The call has just connected, and you say hello.]";

/** One time that Dolphin has the floor. */
class Turn {
  readonly controller = new AbortController();
  readonly playback = new Playback();
  readonly reader = new SentenceReader();
  progress: ReplyProgress = { steps: [], text: "" };
  /** Everything that went to the voice. */
  words = "";
  /** Sentences that the voice has not finished, first the one it is at. */
  waiting: string[] = [];
  isWritten = false;
  hangsUp: EndReason | null = null;

  constructor(readonly onFailure: Line) {}
}

type Floor =
  | { is: "listening" }
  /** Dolphin has the floor, but nothing can be heard yet. */
  | { is: "thinking"; turn: Turn }
  /** `isHeld` while it is quiet because the user makes a sound. */
  | { is: "speaking"; turn: Turn; isHeld: boolean };

type News = { line: Line } | { event: string };
type TimerName = "endOfTurn" | "goOn" | "quiet" | "played" | "silence" | "news" | "stalled" | LineName;
type LineName = "ears" | "voice";

/**
 * Who has the floor in a call. It goes quiet first when the user makes a sound, and decides after that:
 * words take the floor, and a cough or a "hmm" gives it back. It knows nothing of the network or the
 * database, so it can be tried out without either.
 */
export class Conversation {
  /** All that was said, as the model reads it. What the user cut off ends with "…". */
  readonly said: ModelMessage[];
  private readonly parts: Parts;
  private readonly timing: typeof TIMING;
  private readonly timers = new Map<TimerName, NodeJS.Timeout>();
  private floor: Floor = { is: "listening" };
  private ears: Ears | null = null;
  private mouth: Mouth | null = null;
  /** What the user has said since Dolphin last had the floor. */
  private heard = "";
  /** The words that are not final yet. */
  private hearing = "";
  private isUserTalking = false;
  private isMuted = false;
  private hasAsked = false;
  private news: News[] = [];
  private readonly breaks: Record<LineName, number[]> = { ears: [], voice: [] };
  private isOver = false;
  private language = "en-IN";

  constructor(parts: Parts, private voice: Voice, said: ModelMessage[] = []) {
    this.parts = parts;
    this.said = said;
    this.timing = { ...TIMING, ...parts.timing };
  }

  /** Dolphin speaks first, unless this goes on with a call that was cut off. */
  start(): void {
    this.openEars();
    this.openMouth();
    const last = this.said.at(-1);
    // It was cut off before it could answer.
    if (last && isWordsOfUser(last)) return this.think("trouble");
    if (last) return this.listen();
    this.said.push({ role: "user", content: PICKED_UP });
    this.sayLine("hello");
  }

  /** The user picked another voice, and hears it at once. */
  setVoice(voice: Voice): void {
    if (this.isOver) return;
    this.voice = voice;
    if (this.floor.is === "speaking") this.cutIn();
    // What is being written comes in the new voice.
    else this.openMouth();
    if (this.floor.is === "listening" && !this.isUserTalking && !this.heard) this.sayLine("newVoice");
  }

  /** The app was away for a moment, and what was played in between is gone. */
  showAgain(): void {
    if (this.isHeld()) this.goOn();
    this.parts.phone.show(this.floor.is);
  }

  hear(sound: Buffer): void {
    if (!this.isMuted) this.ears?.hear(sound);
  }

  setMuted(isMuted: boolean): void {
    this.isMuted = isMuted;
    // The end of what they were saying will not come any more.
    if (isMuted && this.isUserTalking) this.stopHearing();
    if (this.floor.is === "listening") this.waitQuietly();
  }

  /** The user tapped instead of speaking. */
  interrupt(): void {
    if (this.floor.is === "listening") return;
    this.cutIn();
    this.waitQuietly();
  }

  /** Brings something up as soon as nobody is speaking. */
  tell(news: News): void {
    this.news.push(news);
    if (this.floor.is === "listening") this.waitQuietly();
  }

  /** What was said up to now stays in `said`. */
  close(): void {
    if (this.isOver) return;
    if (this.floor.is !== "listening") this.record(this.floor.turn);
    if (this.heard) this.addWordsOfUser();
    this.isOver = true;
    for (const timer of this.timers.values()) clearTimeout(timer);
    if (this.floor.is !== "listening") this.floor.turn.controller.abort();
    this.ears?.close();
    this.mouth?.close();
  }

  // The user

  private onHeard(heard: Heard): void {
    if (this.isOver) return;
    switch (heard.type) {
      case "started":
        this.hearing = "";
        this.stop("quiet", "news");
        this.waitForWords(this.timing.earsMs);
        this.hold();
        break;
      case "words":
        this.hearing = heard.text;
        this.waitForWords(this.timing.earsMs);
        this.parts.phone.caption("user", join(this.heard, heard.text));
        if (this.floor.is !== "listening" && isMoreThanListening(heard.text)) this.cutIn();
        else this.hold();
        break;
      case "stopped":
        if (this.isHeld()) this.after("goOn", this.timing.afterNoiseMs, () => this.goOn());
        // The final words follow at once.
        this.waitForWords(this.timing.noiseMs);
        break;
      case "said":
        this.isUserTalking = false;
        this.hearing = "";
        this.stop("endOfTurn");
        this.onSaidByUser(heard.text);
    }
  }

  /** While the user talks nobody else does, so that must not go on for good when the ears say no more. */
  private waitForWords(ms: number): void {
    this.isUserTalking = true;
    this.after("endOfTurn", ms, () => this.stopHearing());
  }

  /** Takes what was heard up to now for all of it. */
  private stopHearing(): void {
    this.onHeard({ type: "said", text: this.hearing });
  }

  private onSaidByUser(text: string): void {
    if (this.floor.is !== "listening") {
      const isAnswer = text !== "" && this.isAnswerTo(this.floor);
      if (!isMoreThanListening(text) && !isAnswer) return this.goOn();
      // Whoever answers a question has heard it.
      this.cutIn(isAnswer);
    }
    if (text) {
      this.heard = join(this.heard, text);
      this.language = languageOf(text);
      this.parts.phone.caption("user", this.heard);
    }
    if (!this.heard) return this.listen();
    this.after("endOfTurn", patienceMs(this.heard), () => {
      this.addWordsOfUser();
      this.think("trouble");
    });
  }

  private addWordsOfUser(): void {
    const last = this.said.at(-1);
    const words = this.heard;
    this.heard = "";
    this.hasAsked = false;
    // They went on before Dolphin made a sound.
    if (last && isWordsOfUser(last)) {
      this.said[this.said.length - 1] = { role: "user", content: join(String(last.content), words) };
    } else {
      this.said.push({ role: "user", content: words });
    }
    this.parts.onChange();
  }

  private isAnswerTo(floor: Exclude<Floor, { is: "listening" }>): boolean {
    const { isWritten, waiting, playback, words } = floor.turn;
    return isWritten && waiting.length === 0 && playback.leftMs() < NEARLY_OVER_MS && words.endsWith("?");
  }

  // Who has the floor

  private isHeld(): boolean {
    return this.floor.is === "speaking" && this.floor.isHeld;
  }

  private hold(): void {
    if (this.floor.is !== "speaking") return;
    if (!this.floor.isHeld) {
      this.floor = { ...this.floor, isHeld: true };
      this.stop("played");
      this.floor.turn.playback.hold();
      this.parts.phone.hold();
    }
    this.after("goOn", this.timing.noiseMs, () => this.goOn());
  }

  private goOn(): void {
    this.stop("goOn");
    if (this.floor.is !== "speaking" || !this.floor.isHeld) return;
    this.floor = { ...this.floor, isHeld: false };
    this.floor.turn.playback.goOn();
    this.parts.phone.goOn();
    this.settle(this.floor.turn);
  }

  private cutIn(hasHeardAll = false): void {
    if (this.floor.is === "listening") return;
    const { turn } = this.floor;
    this.record(turn, hasHeardAll);
    turn.controller.abort();
    this.parts.phone.drop();
    this.parts.onChange();
    this.stop("goOn", "played", "silence", "stalled");
    this.floor = { is: "listening" };
    // The voice cannot be told to stop, only to hang up. A new line is ready before it is needed.
    this.openMouth();
    this.parts.phone.show("listening");
  }

  private listen(): void {
    this.floor = { is: "listening" };
    this.parts.phone.show("listening");
    this.waitQuietly();
  }

  private waitQuietly(): void {
    if (this.isUserTalking || this.heard) return;
    if (this.news.length > 0) return this.after("news", this.timing.beforeNewsMs, () => this.bringUpNews());
    const { quietMs, quietWhileBusyMs, quietWhileMutedMs } = this.timing;
    const wait = this.isMuted ? quietWhileMutedMs : !this.hasAsked && this.parts.isBusy() ? quietWhileBusyMs : quietMs;
    this.after("quiet", wait, () => {
      if (!this.hasAsked && !this.isMuted) {
        this.hasAsked = true;
        this.sayLine("stillThere");
      } else {
        this.sayLine("goodbye", "silence");
      }
    });
  }

  private bringUpNews(): void {
    const news = this.news.shift();
    if (!news) return;
    if ("line" in news) return this.sayLine(news.line);
    this.said.push({ role: "user", content: news.event });
    this.think("trouble");
  }

  // Dolphin

  private takeFloor(onFailure: Line): Turn {
    this.stop("quiet", "news", "endOfTurn");
    const turn = new Turn(onFailure);
    this.floor = { is: "thinking", turn };
    return turn;
  }

  private sayLine(line: Line, hangsUp: EndReason | null = null): void {
    const turn = this.takeFloor(line);
    turn.hangsUp = hangsUp;
    turn.progress.text = lineFor(line, this.language);
    this.say(turn, turn.progress.text);
    turn.isWritten = true;
    this.settle(turn);
  }

  private think(onFailure: Line): void {
    const turn = this.takeFloor(onFailure);
    this.parts.phone.show("thinking");
    this.fillSilence(turn, this.timing.firstWordsMs);
    void this.write(turn).catch((error: unknown) => {
      if (turn.controller.signal.aborted) return;
      this.fail(turn, String(error));
    });
  }

  private async write(turn: Turn): Promise<void> {
    const { signal } = turn.controller;
    const sayWhatIsWhole = (isAll = false) => {
      for (const sentence of turn.reader.read(turn.progress.text, isAll)) this.say(turn, sentence);
    };
    for await (const event of this.parts.think([...this.said], this.style(), signal)) {
      if (signal.aborted) return;
      if (event.type === "failed") return this.fail(turn, event.failure.message);
      // A finished step takes its text along.
      if (event.type === "step") sayWhatIsWhole(true);
      turn.progress = advance(turn.progress, event);
      if (event.type === "text" || event.type === "rewind") sayWhatIsWhole();
      if (event.type === "step") turn.reader.restart();
      if (event.type === "tool-call") {
        sayWhatIsWhole(true);
        if (!turn.words && WEB_TOOLS.includes(event.tool)) this.say(turn, lineFor("oneSecond", this.language));
        this.fillSilence(turn, turn.words ? this.timing.slowToolMs : this.timing.firstWordsMs);
      }
      // After a goodbye there is nothing to add.
      if (turn.hangsUp && event.type === "step") {
        if (!turn.words) this.say(turn, lineFor("goodbye", this.language));
        break;
      }
    }
    sayWhatIsWhole(true);
    // The model does not always hang up after its goodbye, and then both would wait.
    const asked = this.said.filter(isWordsOfUser).at(-1)?.content;
    if (isGoodbye(String(asked ?? "")) && isGoodbye(turn.words)) turn.hangsUp ??= "goodbye";
    turn.isWritten = true;
    this.stop("silence");
    this.settle(turn);
  }

  private fillSilence(turn: Turn, afterMs: number): void {
    this.after("silence", afterMs, () => {
      if (turn.isWritten || turn.waiting.length > 0 || turn.playback.leftMs() > 0) return;
      this.say(turn, lineFor(turn.words ? "almostThere" : "oneSecond", this.language));
    });
  }

  private fail(turn: Turn, problem: string): void {
    this.parts.warn(`Could not answer: ${problem}`);
    this.stop("silence");
    turn.progress = { ...turn.progress, text: lineFor(turn.onFailure, this.language) };
    this.say(turn, turn.progress.text);
    turn.isWritten = true;
    this.settle(turn);
  }

  private style(): SpeakingStyle {
    const words = this.said.filter(isWordsOfUser).map(({ content }) => String(content));
    return { language: languageToSpeak(words), isWoman: this.voice.isWoman };
  }

  /** Called from the call when the user said goodbye. */
  hangUp(): void {
    if (this.floor.is !== "listening") this.floor.turn.hangsUp = "goodbye";
  }

  private say(turn: Turn, sentence: string): void {
    const words = toSpeech(sentence);
    if (!/[\p{L}\p{N}]/u.test(words) || (turn.words && isHelpdesk(words))) return;
    this.language = languageOf(words);
    turn.words = join(turn.words, words);
    turn.waiting.push(words);
    this.parts.phone.caption("dolphin", turn.words);
    this.expectVoice();
    // Without a line it is said once there is one again.
    this.mouth?.say(words, this.language);
  }

  private expectVoice(): void {
    this.after("stalled", this.timing.voiceMs, () => this.loseMouth("it says nothing"));
  }

  private onSound(sound: Buffer): void {
    if (this.isOver || this.floor.is === "listening") return;
    const { turn } = this.floor;
    if (this.floor.is === "thinking") {
      this.floor = { is: "speaking", turn, isHeld: false };
      this.parts.phone.show("speaking");
      if (this.isUserTalking) this.hold();
    }
    this.expectVoice();
    turn.playback.add(sound.length / 2 / (SPOKEN_RATE / 1000));
    this.parts.phone.play(sound);
  }

  private onSentenceSaid(): void {
    if (this.isOver || this.floor.is === "listening") return;
    this.floor.turn.waiting.shift();
    if (this.floor.turn.waiting.length === 0) this.stop("stalled");
    this.settle(this.floor.turn);
  }

  /** Gives the floor back once all of a turn was heard. */
  private settle(turn: Turn): void {
    if (this.floor.is === "listening" || this.floor.turn !== turn || this.isHeld()) return;
    if (!turn.isWritten || turn.waiting.length > 0) return;
    this.after("played", Math.ceil(turn.playback.leftMs()), () => {
      this.record(turn, true);
      this.floor = { is: "listening" };
      this.parts.onChange();
      if (turn.hangsUp) return this.end(turn.hangsUp);
      this.listen();
    });
  }

  /** What the user heard of a turn, and what it found out. */
  private record(turn: Turn, isWhole = false): void {
    const { progress, playback, words } = turn;
    if (isWhole) {
      // As it was said, so that it does not learn from what was left out.
      this.said.push(...progress.steps.flatMap(onlyTools), ...(words ? [{ role: "assistant" as const, content: words }] : []));
      return;
    }
    const heard = words.slice(0, Math.round(words.length * playback.heardShare())).replace(/\s*\S*$/u, "");
    this.said.push(...progress.steps.flatMap(onlyTools), ...(heard ? [{ role: "assistant" as const, content: `${heard}…` }] : []));
  }

  private end(reason: EndReason): void {
    if (this.isOver) return;
    this.close();
    this.parts.onOver(reason);
  }

  // The lines to the ears and the voice

  private openEars(): void {
    this.ears = this.parts.openEars(
      (heard) => this.onHeard(heard),
      (why) => {
        this.ears = null;
        if (this.isOver) return;
        if (this.isUserTalking) this.stopHearing();
        this.comeBack("ears", why, () => this.openEars());
      },
    );
  }

  private openMouth(): void {
    this.stop("voice");
    this.mouth?.close();
    this.mouth = this.parts.openMouth(
      this.voice,
      (sound) => this.onSound(sound),
      () => this.onSentenceSaid(),
      (why) => this.loseMouth(why),
    );
    if (this.floor.is === "listening") return;
    for (const words of this.floor.turn.waiting) this.mouth.say(words, languageOf(words));
  }

  private loseMouth(why: string): void {
    this.mouth?.close();
    this.mouth = null;
    if (this.isOver) return;
    this.stop("stalled");
    this.comeBack("voice", why, () => {
      this.openMouth();
      if (this.floor.is !== "listening" && this.floor.turn.waiting.length > 0) this.expectVoice();
    });
  }

  private comeBack(line: LineName, why: string, open: () => void): void {
    this.parts.warn(`The ${line} went away: ${why}`);
    const recent = this.breaks[line].filter((at) => at > Date.now() - BREAKS_WITHIN_MS);
    this.breaks[line] = [...recent, Date.now()];
    const wait = OPEN_AGAIN_MS[recent.length];
    if (wait === undefined) return this.end("trouble");
    this.after(line, wait, open);
  }

  private after(name: TimerName, ms: number, act: () => void): void {
    this.stop(name);
    this.timers.set(name, setTimeout(() => !this.isOver && act(), ms));
  }

  private stop(...names: TimerName[]): void {
    for (const name of names) clearTimeout(this.timers.get(name));
  }
}

function join(before: string, after: string): string {
  return [before, after].filter(Boolean).join(" ");
}

/** The words of a turn that was cut off are counted apart from what its tools found. */
function onlyTools(message: ModelMessage): ModelMessage[] {
  if (message.role !== "assistant") return [message];
  if (typeof message.content === "string") return [];
  const calls = message.content.filter(({ type }) => type === "tool-call");
  return calls.length > 0 ? [{ ...message, content: calls }] : [];
}
