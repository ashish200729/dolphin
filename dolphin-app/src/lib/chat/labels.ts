import type { Bubble } from '@/lib/chat/bubbles';
import type { AgentStep, AssistantMessage, ToolStep, Work } from '@/lib/chat/types';

type StepLabels = Record<ToolStep['status'], string>;

const TOOL_LABELS: Record<string, (subject: string | null) => StepLabels> = {
  getCurrentTime: (place) => {
    const time = place ? `the time in ${place}` : 'the time';
    return labels(`Checking ${time}`, `Checked ${time}`, `check ${time}`);
  },
  searchWeb: (query) => {
    const search = query ? `the web for “${query}”` : 'the web';
    return labels(`Searching ${search}`, `Searched ${search}`, `search ${search}`);
  },
  readWebPages: (sites) => {
    const pages = sites ?? 'a web page';
    return labels(`Reading ${pages}`, `Read ${pages}`, `read ${pages}`);
  },
  remember: (subject) => {
    const item = subject ? `“${subject}”` : 'that';
    return labels(`Saving ${item}`, `Saved ${item}`, `save ${item}`);
  },
  search_memory: (query) => {
    const what = query ? `memory for “${query}”` : 'memory';
    return labels(`Checking ${what}`, `Checked ${what}`, `check ${what}`);
  },
  forget: (subject) => {
    const what = subject ? `“${subject}”` : 'memory';
    return labels(`Forgetting ${what}`, `Forgot ${what}`, `forget ${what}`);
  },
  search_mail: (query) => {
    const search = query ? `Gmail for “${query}”` : 'Gmail';
    return labels(`Searching ${search}`, `Searched ${search}`, `search ${search}`);
  },
  read_mail: () => labels('Reading a mail', 'Read a mail', 'read the mail'),
  send_mail: (to) => sending('mail', 'Mail', to),
  reply_mail: () => labels('Answering the mail', 'Answered the mail', 'answer the mail'),
  forward_mail: (to) => labels(`Forwarding${toWhom(to)}`, `Forwarded${toWhom(to)}`, 'forward the mail'),
  draft_mail: () => labels('Saving a draft in Gmail', 'Saved a draft in Gmail', 'save the draft'),
  send_draft: () => sending('the draft', 'The draft', null),
  organize_mail: (change) =>
    MAIL_CHANGES[change ?? ''] ?? labels('Tidying up your mail', 'Tidied up your mail', 'change the mail'),
  update_reminder: (action) => {
    const what = action ? `reminder (${action})` : 'reminder';
    return labels(`Updating ${what}`, `Updated ${what}`, `update ${what}`);
  },
};
const MAIL_CHANGES: Record<string, StepLabels> = {
  archive: labels('Archiving mail', 'Archived mail', 'archive mail'),
  trash: labels('Moving mail to the trash', 'Moved mail to the trash', 'move mail to the trash'),
  mark_spam: labels('Marking mail as spam', 'Marked mail as spam', 'mark mail as spam'),
};
const OTHER_TOOL: StepLabels = {
  running: 'Using a tool',
  done: 'Used a tool',
  failed: 'A tool did not work',
};

function labels(running: string, done: string, failed: string): StepLabels {
  return { running, done, failed: `Could not ${failed}` };
}

function toWhom(recipients: string | null): string {
  return recipients ? ` to ${recipients}` : '';
}

function sending(what: string, whatFirst: string, to: string | null): StepLabels {
  return {
    running: `Sending ${what}${toWhom(to)}`,
    done: `Sent ${what}${toWhom(to)}`,
    // Perhaps Dolphin asks first who it is for, or nobody knows whether it went out.
    failed: `${whatFirst} was not confirmed as sent`,
  };
}

export const THINKING = 'Thinking';
/** The words for it as time goes by, so that nobody wonders whether it is stuck. */
export const STILL_THINKING: { afterMs: number; label: string }[] = [
  { afterMs: 900, label: THINKING },
  { afterMs: 10_000, label: 'Still thinking' },
  { afterMs: 25_000, label: 'This one needs a little longer' },
];
const WRITING: Record<Bubble['kind'], string> = {
  words: 'Typing…',
  table: 'Making a table…',
  code: 'Writing the code…',
};

export function toAgentStep({ id, tool, status, subject }: ToolStep): AgentStep {
  return { id, status, label: (TOOL_LABELS[tool]?.(subject) ?? OTHER_TOOL)[status] };
}

/** What Dolphin is doing right now. `writing` is what it says next, if that has begun. */
export function activityOf(
  { status, steps, isRetrying }: Pick<AssistantMessage, 'status' | 'steps' | 'isRetrying'>,
  writing: Bubble['kind'] | null,
  isConnectionLost: boolean,
): string {
  if (status === 'working' && isConnectionLost) return 'Connection lost. Reconnecting';
  if (status === 'working' && isRetrying) return 'Taking longer than usual. Trying again';
  // What it said before the tool still has to land.
  if (writing) return WRITING[writing];

  const running = steps.findLast((step) => step.status === 'running');
  return running ? toAgentStep(running).label : THINKING;
}

/** All the longer work that goes on, in one line. Null when there is none. */
export function workLabelOf(work: Work[]): string | null {
  if (work.length <= 1) return work[0]?.title ?? null;
  return `Working on ${work.length} things`;
}

/** Names the time a message was written, with the day the way people say it. */
export function timeLabel(date: Date, today: Date): string {
  const time = date.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  return `${dayLabel(date, today)} ${time}`;
}

function dayLabel(date: Date, today: Date): string {
  const daysAgo = Math.round((startOfDay(today) - startOfDay(date)) / 86_400_000);
  if (daysAgo <= 0) return 'Today';
  if (daysAgo === 1) return 'Yesterday';
  return date.toLocaleDateString(undefined, {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    ...(date.getFullYear() !== today.getFullYear() && { year: 'numeric' }),
  });
}

function startOfDay(date: Date): number {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
}
