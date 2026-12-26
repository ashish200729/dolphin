import "dotenv/config";

import type { ModelMessage } from "ai";

import { type NewJob, runAgent } from "../src/agent-core/index.ts";
import { describeWork } from "../src/jobs/describe-work.ts";

/**
 * Measures with the real model whether Dolphin hands over the right work: how many jobs a message
 * starts, and what it says first. It searches nothing, so a run costs little.
 *
 *   npm run eval:routing -- [rounds] [part of a case's name]
 */
interface Case {
  name: string;
  say: string;
  /** What was said before. */
  before?: ModelMessage[];
  underWay?: string;
  jobs: number;
  stops?: number;
}

const NOTHING = describeWork([], []);
const user = (content: string): ModelMessage => ({ role: "user", content });
const dolphin = (content: string): ModelMessage => ({ role: "assistant", content });
const TREKS = describeWork(
  [{ id: "3f2a91bc", title: "Finding weekend treks", status: "working", createdAt: new Date(Date.now() - 60_000) }],
  [
    { jobId: "3f2a91bc", kind: "research", title: "Easy treks", status: "finished" },
    { jobId: "3f2a91bc", kind: "research", title: "Hard treks", status: "working" },
  ],
);

const CASES: Case[] = [
  { name: "one: internships", say: "Research software internships in Bangalore for summer 2027", jobs: 1 },
  { name: "one: treks", say: "Find weekend treks near Pune", jobs: 1 },
  { name: "one: phones", say: "Compare 3 phones under 20000", jobs: 1 },
  { name: "one: scholarships", say: "Find 3 AI scholarships for Indian students that are still open", jobs: 1 },
  { name: "one: insurance", say: "Compare health insurance for my parents, both over 60, and tell me what to ask", jobs: 1 },
  { name: "one: hinglish trip", say: "Mummy papa ke liye Jaipur ka 3 din ka plan banao, kam chalna pade", jobs: 1 },
  { name: "one: hindi", say: "दिल्ली में सबसे अच्छे सरकारी अस्पतालों की तुलना करो", jobs: 1 },
  { name: "one: trip with parts", say: "Plan a 4 day Goa trip for two under 25000 with flights from Pune, hotel and food", jobs: 1 },
  { name: "one: course plan", say: "Find free courses to learn Excel and turn them into a two-week plan", jobs: 1 },
  { name: "one: moving", say: "I'm moving to Bangalore. Compare Indiranagar, HSR and Whitefield on rent, commute to MG Road and safety", jobs: 1 },
  { name: "two: scholarships and scooters", say: "Compare 3 AI scholarships for Indian students and also find the best electric scooter under 1 lakh", jobs: 2 },
  { name: "three: in parallel", say: "Do these in parallel: research software internships in Bangalore for summer 2027, compare 3 phones under 20000, and find weekend treks near Pune", jobs: 3 },
  { name: "three: student", say: "I need three things: AI scholarships for Indian students with open deadlines, free courses to learn SQL, and laptops under 60000 for coding", jobs: 3 },
  { name: "three: hinglish", say: "Ek saath ye sab dekho: mummy papa ke liye health insurance, Jaipur ka 3 din ka plan, aur 1 lakh ke andar best electric scooter", jobs: 3 },
  { name: "none: fact", say: "What is the capital of Australia?", jobs: 0 },
  { name: "none: one search", say: "Who is the CM of Karnataka?", jobs: 0 },
  { name: "none: writing", say: "Write a short birthday message for my sister", jobs: 0 },
  { name: "none: explain", say: "Explain recursion simply", jobs: 0 },
  { name: "none: thanks", say: "thanks, that helps", before: [user("What is 2+2?"), dolphin("4.")], jobs: 0 },
  { name: "change", say: "only easy ones, my parents are coming", before: [user("Find weekend treks near Pune"), dolphin("I am looking into weekend treks near Pune.")], underWay: TREKS, jobs: 1, stops: 1 },
  { name: "stop", say: "actually stop, I don't need it", before: [user("Find weekend treks near Pune"), dolphin("I am looking into weekend treks near Pune.")], underWay: TREKS, jobs: 0, stops: 1 },
  { name: "how far", say: "how far are you?", before: [user("Find weekend treks near Pune"), dolphin("I am looking into weekend treks near Pune.")], underWay: TREKS, jobs: 0 },
  { name: "add", say: "also compare 3 phones under 20000", before: [user("Find weekend treks near Pune"), dolphin("I am looking into weekend treks near Pune.")], underWay: TREKS, jobs: 1, stops: 0 },
];

const AT_ONCE = 6;
/** One line about what it does. More is an answer from memory. */
const LONGEST_LINE = 220;

async function run({ say, before = [], underWay = NOTHING, jobs, stops = 0 }: Case): Promise<string[]> {
  const started: NewJob[] = [];
  let stopped = 0;
  let text = "";
  let end = "";
  const desk = {
    describe: async () => (stopped > 0 ? NOTHING : underWay),
    start: async (jobs: NewJob[]) => void started.push(...jobs),
    stop: async () => {
      stopped += 1;
      return ["Finding weekend treks"];
    },
  };
  for await (const event of runAgent({ history: [...before, user(say)], desk: () => desk })) {
    if (event.type === "text") text += event.text;
    if (event.type === "rewind") text = event.text;
    if (event.type === "finished") end = event.type;
    if (event.type === "failed") end = `failed: ${event.failure.message}`;
    // It decided to look it up here. What it finds does not matter.
    if (event.type === "tool-call" && jobs > 0 && event.tool === "searchWeb") break;
  }

  const problems: string[] = [];
  if (started.length !== jobs) {
    problems.push(`${started.length} jobs instead of ${jobs}: ${started.map(({ title }) => title).join(" | ")}`);
  }
  if (stopped !== stops) problems.push(`stopped ${stopped} times instead of ${stops}`);
  if (end.startsWith("failed")) problems.push(end);
  if (started.length > 0 && !text.trim()) problems.push("said nothing");
  if (started.length > 0 && text.trim().length > LONGEST_LINE) problems.push(`said too much: ${text.length}`);
  return problems;
}

const [rounds = "3", only = ""] = process.argv.slice(2);
const cases = CASES.filter(({ name }) => name.includes(only));
const queue = cases.flatMap((one) => Array.from({ length: Number(rounds) }, () => one));
const problems = new Map<string, string[]>(cases.map(({ name }) => [name, []]));
await Promise.all(
  Array.from({ length: AT_ONCE }, async () => {
    for (let next = queue.shift(); next; next = queue.shift()) {
      const found = await run(next).catch((error: unknown) => [`broke: ${String(error)}`]);
      if (found.length > 0) problems.get(next.name)?.push(found.join("; "));
    }
  }),
);

let good = 0;
for (const [name, found] of problems) {
  good += Number(rounds) - found.length;
  console.log(`${Number(rounds) - found.length}/${rounds}  ${name}${found.map((one) => `\n       ${one}`).join("")}`);
}
console.log(`\n${good} of ${cases.length * Number(rounds)} right`);
process.exit(0);
