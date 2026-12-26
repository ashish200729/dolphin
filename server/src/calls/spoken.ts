/** Everything about words that are heard or said, and nothing about sound. */

/** After these a person usually goes on, so the end of what they said is not the end of their turn. */
const UNFINISHED =
  /(?:^|[\s,])(?:and|but|so|or|because|if|then|that|which|um+|uh+|aur|lekin|par|magar|ya|kyunki|kyonki|agar|toh|to|matlab|और|लेकिन|पर|मगर|या|क्योंकि|अगर|तो|मतलब)[,.…।]*$/iu;
/** The same, but Hindi often ends with one of these, as in "थोड़ा detail में।". Then there is a full stop. */
const UNFINISHED_WITHOUT_A_STOP =
  /(?:^|[\s,])(?:the|a|an|to|with|of|for|like|ki|ka|ke|ko|se|mein|कि|का|की|के|को|से|में)[,…]*$/iu;
const ENDS_A_SENTENCE = /[.!।…]["'”’)]*$/u;
const ENDS_A_QUESTION = /\?["'”’)]*$/u;

/** How much longer to wait once the user is quiet and their words are there. */
export function patienceMs(said: string): number {
  const text = said.trim();
  if (UNFINISHED.test(text) || UNFINISHED_WITHOUT_A_STOP.test(text) || /[,:…-]$/u.test(text)) return 1_300;
  if (ENDS_A_QUESTION.test(text)) return 0;
  return ENDS_A_SENTENCE.test(text) ? 150 : 450;
}

/** What people say while they listen. It does not ask for anything. */
const LISTENING = new Set(
  "haan han haa ha hmm hm mm mmm mhm uh huh uhhuh ok okay okey achha accha acha theek thik hai sahi right yeah yep yes ji oh wow nice cool हाँ हां हा हम्म हम हूँ हूं अच्छा ठीक है जी सही ओके ओह वाह".split(
    " ",
  ),
);

/** Whether the words are more than a sign that the user is listening. */
export function isMoreThanListening(said: string): boolean {
  return wordsOf(said).some((word) => !LISTENING.has(word));
}

function wordsOf(text: string): string[] {
  return text.toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu) ?? [];
}

const SHORT_FORMS = /(?:^|\s)(?:mr|mrs|ms|dr|prof|st|rs|no|vs|etc|approx|e\.g|i\.e|डॉ|श्री|रु)\.$/iu;
/** Then the voice has something to begin with while the rest of a long sentence is written. */
const LONG_ENOUGH_FOR_A_PAUSE = 60;

/** Takes the sentences out of a text that is still being written, as soon as each is whole. */
export class SentenceReader {
  private at = 0;

  /** `text` is all there is so far. `isWhole` takes the rest too, when no more will come. */
  read(text: string, isWhole = false): string[] {
    // It was written again from some earlier point. What was said is said.
    this.at = Math.min(this.at, text.length);
    const sentences: string[] = [];
    for (let end = this.endOfNext(text); end !== -1; end = this.endOfNext(text)) {
      sentences.push(text.slice(this.at, end));
      this.at = end;
    }
    if (isWhole) {
      sentences.push(text.slice(this.at));
      this.at = text.length;
    }
    return sentences.map((sentence) => sentence.trim()).filter(Boolean);
  }

  /** The next text is another one. */
  restart(): void {
    this.at = 0;
  }

  private endOfNext(text: string): number {
    // A mark at the very end may still turn out to be the middle of "3.5" or "...".
    for (const match of text.slice(this.at).matchAll(/[.!?।…]+["'”’)]*\s|\n+|[,;:—]\s/gu)) {
      const end = this.at + match.index + match[0].length;
      const sentence = text.slice(this.at, end).trim();
      if (/^[,;:—]/u.test(match[0]) && sentence.length < LONG_ENOUGH_FOR_A_PAUSE) continue;
      if (SHORT_FORMS.test(sentence)) continue;
      return end;
    }
    return -1;
  }
}

/** The model is told to write for the ear. This is for when it does not. */
export function toSpeech(text: string): string {
  return text
    .replace(/!?\[([^\]]*)\]\((?:[^()\s]|\([^()\s]*\))*\)/gu, "$1")
    .replace(/https?:\/\/\S+/gu, "")
    .replace(/[[(<*_`]*\b(?:endCall|sendToChat|startWork|stopWork|searchWeb|readWebPages|search_memory|update_reminder)\b[\])>*_`]*(?:\([^)]*\))?/gu, "")
    .replace(/^\s*(?:#{1,6}|[-*•]|\d+[.)])\s+/gmu, "")
    .replace(/[*_`~|<>[\]{}]+/gu, " ")
    .replace(/\p{Extended_Pictographic}|\u{FE0F}|\u{200D}|[\u{1F3FB}-\u{1F3FF}]/gu, "")
    .replace(/\s+/gu, " ")
    .trim();
}

/** Sarvam's voice needs to know the language. The script tells it, because we write each in its own. */
const SCRIPTS: [RegExp, string][] = [
  [/\p{Script=Bengali}/u, "bn-IN"],
  [/\p{Script=Tamil}/u, "ta-IN"],
  [/\p{Script=Telugu}/u, "te-IN"],
  [/\p{Script=Gujarati}/u, "gu-IN"],
  [/\p{Script=Kannada}/u, "kn-IN"],
  [/\p{Script=Malayalam}/u, "ml-IN"],
  [/\p{Script=Gurmukhi}/u, "pa-IN"],
  [/\p{Script=Oriya}/u, "od-IN"],
  [/\p{Script=Devanagari}/u, "hi-IN"],
];

/** Marathi has the letters of Hindi, but not these words. */
const MARATHI = /(?:^|[^\p{L}\p{M}])(?:आहे|आहेत|आहेस|नाही|मला|तुला|काय|आणि|झालं|झाले|कसं|कसा|पाहिजे|होतं)(?![\p{L}\p{M}])/u;

export function languageOf(text: string): string {
  if (MARATHI.test(text)) return "mr-IN";
  return SCRIPTS.find(([script]) => script.test(text))?.[1] ?? "en-IN";
}

/** What Dolphin says without asking the model. One of each is picked, because a person does not repeat themselves. */
const LINES = {
  hello: {
    "en-IN": ["Hey! What's up?", "Hey, you! How's it going?", "Hey! Good to hear you.", "Hi! How's your day been?", "Hey hey! What's happening?"],
  },
  oneSecond: {
    "hi-IN": ["एक second, देखने दो।", "हम्म, रुको ज़रा।", "अच्छा, एक second।"],
    "en-IN": ["Hang on, let me look.", "Hmm, one sec.", "Okay, give me a second."],
  },
  almostThere: {
    "hi-IN": ["बस, हो ही गया।", "थोड़ा सा और।"],
    "en-IN": ["Almost there.", "Still looking, one moment."],
  },
  trouble: {
    "hi-IN": ["Sorry, line थोड़ी अटक गई। फिर से बोलो?"],
    "en-IN": ["Sorry, I lost you for a second. Say that again?"],
  },
  stillThere: { "hi-IN": ["Hello? सुन रहे हो?"], "en-IN": ["Hello? You still there?"] },
  goodbye: {
    "hi-IN": ["चलो, बाद में बात करते हैं। Bye!", "ठीक है, bye! ध्यान रखना।"],
    "en-IN": ["Alright, talk later. Bye!", "Okay, bye! Take care."],
  },
  almostOver: {
    "hi-IN": ["वैसे, हमारे पास बस एक minute बचा है।"],
    "en-IN": ["By the way, we've got about a minute left."],
  },
  newVoice: { "hi-IN": ["तो, अब कैसी लग रही है मेरी आवाज़?"], "en-IN": ["So, how do I sound now?"] },
};
export type Line = keyof typeof LINES;

export function lineFor(line: Line, language: string): string {
  const inLanguages: Record<string, string[]> = LINES[line];
  const lines = inLanguages[language] ?? inLanguages["en-IN"] ?? [];
  return lines[Math.floor(Math.random() * lines.length)] ?? "";
}

/** What a helpdesk says to end its turn, and no friend does. */
const HELPDESK =
  /how (?:can|may) i (?:help|assist)|what (?:do|did|would|can) (?:you|i) (?:need|want|like|do for)|anything else|what(?:'s)? (?:else|next)\b|let me know if|(?:happy|here|glad) to (?:help|assist)|feel free|(?:need|want) (?:any |some |my )?help\b|(?:can|could) (?:i )?help you|help with something|और कुछ (?:चाहिए|बताऊँ|बताऊं|जानना|पूछना|काम)|(?:क्या|कैसे) (?:मदद|help)|(?:मदद|help) (?:चाहिए|करूँ|कर सकता|कर सकती)/iu;

export function isHelpdesk(sentence: string): boolean {
  return HELPDESK.test(sentence);
}

const GOODBYE =
  /(?<![\p{L}\p{M}])(?:bye|goodbye|good night|talk (?:to you )?(?:later|soon)|see you|take care|बाय|अलविदा|फिर मिलते|बाद में बात)(?![\p{L}\p{M}])/iu;
/** Longer than this, it is about something else as well. */
const LONGEST_GOODBYE = 14;

/** Whether this is a goodbye and nothing else. */
export function isGoodbye(said: string): boolean {
  return GOODBYE.test(said) && !/[?？]\s*$/.test(said) && said.trim().split(/\s+/).length <= LONGEST_GOODBYE;
}

/** Hindi words in English letters, which speech recognition now and then writes. None of them is English. */
const ROMANIZED_HINDI = new Set(
  "kya hai hain hoon hu ho tum tumhe mujhe mera meri mere tera teri tumhara bhai yaar nahi nahin kaise kaisa kaisi kyun kyon kab kahan kaun aaj kal abhi accha acha theek thik kar karo karna karke raha rahe rahi gaya gayi batao bata bolo bol dekho dekh chalo chal wala wali aur lekin matlab bahut thoda sab kuch koi mein hum aap apna apne diya liya chahiye sakta sakte sakti".split(
    " ",
  ),
);
const ASKS_FOR = /(?:\b(?:in|speak|talk in)\s+(english|hindi)\b|\b(english|hindi)\s*(?:में|mein|me\b|m\b))/giu;
const LANGUAGE_NAMES: Record<string, string> = {
  "bn-IN": "Bengali",
  "ta-IN": "Tamil",
  "te-IN": "Telugu",
  "gu-IN": "Gujarati",
  "kn-IN": "Kannada",
  "ml-IN": "Malayalam",
  "pa-IN": "Punjabi",
  "od-IN": "Odia",
  "mr-IN": "Marathi",
  "hi-IN": "Hindi",
};

/** The language of some words, or null when they are too few to tell, such as "okay". */
function languageSpoken(said: string): string | null {
  const byScript = LANGUAGE_NAMES[languageOf(said)];
  if (byScript) return byScript;
  const words = wordsOf(said).filter((word) => !LISTENING.has(word) || ROMANIZED_HINDI.has(word));
  const hindi = words.filter((word) => ROMANIZED_HINDI.has(word)).length;
  if (hindi >= 2 && hindi >= words.length * 0.3) return "Hindi";
  return words.length > 0 && hindi < words.length ? "English" : null;
}

/**
 * The language to answer in: the one the user asked for, or else the one they spoke last. A call starts in
 * English. `said` is what the user said, oldest first.
 */
export function languageToSpeak(said: string[]): string {
  const asked = [...said.join("\n").matchAll(ASKS_FOR)].at(-1);
  if (asked) return (asked[1] ?? asked[2] ?? "").toLowerCase() === "hindi" ? "Hindi" : "English";
  for (const words of [...said].reverse()) {
    const language = languageSpoken(words);
    if (language) return language;
  }
  return "English";
}
