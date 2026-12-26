export interface EmailCard {
  kind: 'email';
  to: string;
  from: string;
  body: string;
  status: 'pending' | 'approved' | 'declined';
}

export interface ToggleCard {
  kind: 'event' | 'routine';
  title: string;
  detail: string;
  isActive: boolean;
}

export type ResultCard = EmailCard | ToggleCard;

/** Something Dolphin did, in words. */
export interface AgentStep {
  id: string;
  label: string;
  status: 'running' | 'done' | 'failed';
}

export interface ToolStep {
  id: string;
  tool: string;
  status: AgentStep['status'];
  /** What it was about, such as the place whose time was checked. */
  subject: string | null;
  /** How much of the reply's text was there before it. */
  at: number;
}

export type ReplyStatus = 'working' | 'paused' | 'finished' | 'stopped' | 'failed';

export type ReplyFailure =
  | 'busy'
  | 'unavailable'
  | 'empty'
  | 'refused'
  | 'interrupted'
  | 'internal';

export type FileKind = 'image' | 'pdf' | 'document' | 'spreadsheet' | 'slides' | 'text';

/** A file that belongs to a message. What is in it stays on the server. */
export interface Attachment {
  id: string;
  name: string;
  kind: FileKind;
  /** In bytes. */
  size: number;
  /** Only for pictures, so that there is room for one before it has loaded. */
  width: number | null;
  height: number | null;
}

export interface UserMessage {
  id: string;
  role: 'user';
  text: string;
  createdAt: string;
  /** Set until the server has the message. */
  delivery?: 'sending' | 'failed';
  attachments?: Attachment[];
  /** Only for a voice call, which has no text. */
  call?: { seconds: number; isLive: boolean };
}

export interface AssistantMessage {
  id: string;
  role: 'assistant';
  status: ReplyStatus;
  steps: ToolStep[];
  text: string;
  failure: ReplyFailure | null;
  /** The model could not be reached, and the server is about to ask it again. */
  isRetrying: boolean;
  createdAt: string;
}

export type ChatMessage = UserMessage | AssistantMessage;

/** Longer work that goes on while the user chats. Its answer comes by itself, as a message. */
export interface Work {
  id: string;
  /** What Dolphin is doing, in words. */
  title: string;
}

export interface WorkNews {
  work: Work[];
  /** The newest message on the server. One that we do not have has come by itself. */
  latestId: string | null;
}

export interface ChatPage {
  messages: ChatMessage[];
  /** Where the next older page starts, or null at the start of the chat. */
  nextBefore: number | null;
}

/** `reply` replaces what we have of a reply, and `text` goes after it. */
export type ReplyEvent =
  | { type: 'reply'; reply: AssistantMessage }
  | { type: 'text'; text: string };
