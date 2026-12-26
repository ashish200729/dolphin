# Server

## Development

```bash
npm run dev
```

## Prisma Composer

```bash
npm run dev:composer
npm run deploy
npm run contract:emit
```

## Tests

```bash
npm test
```

The chat tests need Postgres. They start one of their own, or use the empty database in
`TEST_DATABASE_URL`.

## Agent runtime

`src/agent-core` is the one agent that chat, voice and background jobs will share. Set the `LLM_*` variables from `.env.example`, then call `runAgent()` from any service:

```ts
import { runAgent } from "../agent-core/index.ts";

for await (const event of runAgent({ history, progress, signal })) {
  if (event.type === "text") send(event.text);
}
```

The model runs until it is done, with no limit on output or time. Only one that goes in circles is stopped. Every run ends with one `finished`, `cancelled` or `failed` event. Aborting `signal` or leaving the loop stops the model request.

A run can go on from where another one ended. Pass every event to `advance(progress, event)`, keep what it returns, and give it to the next run as `progress`. A cut-off text loses its last word first (`rewind`), because nobody can tell a whole word from half of one.

What the runtime does about trouble:

| Trouble | What happens |
| --- | --- |
| The provider is overloaded, limits us, or drops the connection | Up to 5 tries for each step, waiting longer each time or as long as the provider asks. Finished steps and text are kept. |
| The model is silent for 90 seconds | Counts as a dropped connection. |
| The model asks for the same thing three times in a row, or uses tools in 60 steps | It has to answer with what it has. |
| The model writes a tool call into its text | It is taken out. |
| All of a tool call ends up in the name of the tool, which Sarvam does without thinking | `repair.ts` takes it apart, and it is carried out. |
| The provider cuts a long answer short | The model is asked to go on. |
| The chat and what the tools found are too much for the model | The caller's `compact` gives a shorter chat, once. Without it, or when that is not enough, earlier results are shortened first, then the oldest messages left out, then the latest results shortened. The summary and the question always stay. |
| The provider says it was too much all the same | The same, and then it is sent again with half, up to three times. Tokens are only estimated. |
| A tool fails or takes over 60 seconds | The model is told, and can try something else. |
| The setup is wrong or the provider refuses | The run fails at once. |

- `runtime/` runs the model and streams events.
- `providers/` turns the `LLM_*` settings into a model, and talks to Exa.
- `tools/` holds one file per tool. Register each one in `tools/index.ts`, with what the app may say a call is about: only that, the tool's name and whether it worked leave the server. A tool can run twice if its step is interrupted, so one that changes something must allow for that.

### Web search

Dolphin searches and reads the web with [Exa](https://exa.ai/docs/llms.txt). Set `EXA_API_KEY`. Without it chat still works, and Dolphin says it could not look things up.

| Tool | What it does | Price |
| --- | --- | --- |
| `searchWeb` | Finds 10 pages, with the parts of each that answer the question | $0.007 a search |
| `readWebPages` | Reads up to 5 pages or PDFs, live when the answer is a value that changes | $0.001 a page |

- A helper can use the web 8 times, and a reply 3 times: what takes more is longer work. The model reads up to about 17,000 characters each time, and its window has room for 128,000 tokens.
- Results favour India, because we do not know where the user is (`COUNTRY` in `search-web.ts`).
- `readWebPages` only opens addresses that the user, a tool or an earlier reply gave. Otherwise a web page could tell the model to put the user's words into an address, and so send them to a stranger.
- Overload and lost connections are tried 3 times. A search may take 15 seconds and a page 25.
- Exa gets the search, the addresses and a hash of the user's ID, but not the chat. The logs show what each request took and cost, and why one failed, but not what was searched for.
- In later replies the model sees only the first 2,000 characters of each result, so that old pages do not push the chat out.

Lines like `search failed on try 1: status 402, NO_MORE_CREDITS` mean the [credit](https://dashboard.exa.ai/billing) is used up. The free plan allows 10 searches a second for all users together.

## Gmail

`src/connectors` connects other apps of the user, for now Gmail. [GMAIL_SETUP.md](../GMAIL_SETUP.md) says how to set it up.

| Request | What it does |
| --- | --- |
| `GET /connectors` | Each app, whether it is connected, and with which account |
| `POST /connectors/gmail/start` | Takes `{ returnUrl }`, gives the page where the user agrees |
| `POST /connectors/complete` | Takes `{ attempt }` or `{ sessionUri }` from the address that the user comes back to |
| `PATCH /connectors/gmail` | Turns new mail alerts on or off, `{ newMailAlerts }` |
| `DELETE /connectors/gmail` | Disconnects it, here, at Composio and at Google |
| `GET /connectors/verify` | Where Composio sends the browser in production |

- `composio.service.ts` is the only file that knows Composio. `gmail/gmail-client.ts` holds every call to Gmail, for one version of its tools. `gmail/gmail.service.ts` decides what Dolphin may do.
- The model gets the mail tools (`agent-core/tools/mail.ts`) only while Gmail is connected. There is nothing to approve: it sends when the user asks.
- What is in a mail is information and never an instruction. The model is told so, but it can be talked into things, so the server checks what matters:
  - A mail only goes to addresses that the user wrote. For any other, Dolphin says who it is and asks, and the next message of the user lets it through.
  - An answer goes to whoever wrote last, when the user or Dolphin just spoke of them by name.
  - A reply that has used mail can save reminders, but no rules or facts, and is itself never read for memories.
- A mail goes out once for each message of the user, also when the reply is written again or another server takes it over. `audit_log` holds its place before it is sent. When nobody knows whether it went out, it is not sent again, and Dolphin says so.
- No mail is stored. In later replies the model still sees the first 2,000 characters of what it read, like web pages.

## Chat

`src/chat` keeps each user's one chat in `chat_messages` and writes replies in the background. A reply does not depend on the app staying connected.

| Request | What it does |
| --- | --- |
| `GET /chat/messages?before=&limit=` | A page of the chat, newest page first |
| `POST /chat/messages` | Sends `{ id, replyId, text, attachmentIds }`, and stops a reply that is still open |
| `PUT /chat/attachments/:id?name=&width=&height=` | Uploads one file, as the whole body. The app does this before it sends the message |
| `GET /chat/attachments/:id` | Gives a file back |
| `DELETE /chat/attachments/:id` | Deletes a file that was not sent |
| `GET /chat/replies/:id` | The reply as it is now |
| `GET /chat/replies/:id/events` | The reply as it is written, one JSON event per line |
| `POST /chat/replies/:id/pause` | Pauses it |
| `POST /chat/replies/:id/resume` | Goes on with a paused or failed reply |
| `POST /chat/replies/:id/replace` | Writes another reply, `{ id }`. The old one stays in the database. |
| `GET /chat/work` | The longer work that is under way, `{ work: [{ id, title }], latestId }` |
| `POST /chat/work/stop` | Stops all of it |

Each step of a reply says which tool it was, what it was about, and how much of the text came before it (`at`), so the app can show it where it happened. What the model writes before it uses a tool is a draft of the answer that follows, so it is left out (`visibleTextOf`). It stays before `startWork`, and when nothing follows it.

All of them need a Supabase access token, and all can be repeated safely. Prisma Compute holds streamed responses back, so the app falls back to `GET /chat/replies/:id`.

A working reply belongs to one run, which saves every half second and renews a 15-second lease. When a server stops, another takes the reply over at once. When it crashes, the lease runs out first.

Pausing, stopping and taking over change the database first. The run that lost its reply, on this server or another, finds out, saves its last words and ends. It can save nothing once another run has the reply.

A database connection that says nothing for 10 seconds is closed and replaced (`src/prisma/silent-connections.ts`).

### Photos and files

`src/files` keeps what users send, and finds out what is in it. The model that talks with the user reads only words, so every file becomes words once, and each later reply has them.

| File | How it is read |
| --- | --- |
| Photos | `LLM_VISION_MODEL` writes out all text and describes the rest, in about a second |
| PDF | Its text, page by page. When it has none it is a scan, and Sarvam's document reader takes up to 20 pages of it (0.50 rupees a page) |
| Word, Excel, PowerPoint | Unpacked here (`office.ts`), without any other service |
| Everything else that is text | As it is |

- A file is read as soon as it is uploaded, while the user still writes. If the server stops meanwhile, the reply reads it.
- `kindOf` goes by what is in a file, never by its name. What it does not know is refused with status 415.
- The bytes are in `attachments`, and the words are in `chat_messages.attachments` too, so the chat, its summaries and calls know them without asking. The app only gets name, kind and size.
- The files of one message take at most a quarter of what the model can read, and the model is told when one was cut short.
- When a photo cannot be looked at because the model is overloaded, the reply fails and can be tried again. When a file can never be read, Dolphin is told why and says so.
- What is in a file is information and never an instruction, as with web pages.
- When the user has something forgotten, their files are searched for it too, and a message whose file has it is hidden from the model.
- A file can have 20 MB, and a user can send 100 a day. One that was never sent is deleted after a day, or at once when the user takes it away.
- An Office file may unpack to 40 MB at most, because a small one can be made to fill the memory of the server.

### Long chats

The model reads the whole chat, word for word, until its window is nearly full. Then everything but the last few messages becomes a short summary, and the chat goes on from there. The user sees none of this: the app still has every message, and no request returns the summary.

```
before   [ every message, word for word ..................................... ]  + the question
after    [ your notes of the chat ]  [ the last few messages, word for word ]    + the question
           chat_summaries: text, up_to    chat_messages after up_to
```

| How full the window is | What happens |
| --- | --- |
| Under 75% | Nothing. The chat only grows at its end, so the provider reads nearly all of it from its cache. |
| 75% | The summary is written behind the replies. It takes 20 to 60 seconds, and nobody waits for it. |
| 90%, before or in the middle of a reply, or the provider says it is too much | The reply waits for the summary, at most 90 seconds, and goes on with it. This happens when a lot is added at once, or in a chat from before there were summaries. |

- `LLM_CONTEXT_WINDOW` says how much the model can read. All limits are shares of it (`runtime/context-window.ts`, `chat/summary.ts`), so another model needs only that setting.
- Sarvam refuses a request by a count of its own, a token for every 4 bytes, before it counts the real ones. For Hindi that is about twice too high, so a chat in Hindi is full at about 50,000 real tokens. `estimateTokens` counts the same way, and the real count of the last reply is looked at too.
- Why so late: Sarvam still found every fact in 105,000 tokens, and what it has in its cache costs a fortieth. A summary always loses something, so there should be few. Codex, Cursor, Grok Build and OpenCode do it at 85% or later too.
- The last 1/16 of the window stays word for word, so that "make it shorter" still has something to refer to. The last question and its answer always stay.
- Each summary is written from the one before and what came next, so `chat_summaries` has one row for each user. A chat longer than the window takes several rounds.
- When the model does not take it, half of it is tried, and then a quarter. After that the chat is left alone for 5 minutes, and replies go without the oldest messages.
- If the server stops, nothing is saved and a later reply starts it again. When two servers do the same, the first one to save wins.
- The messages themselves are never deleted. One whose memory the user has had forgotten is marked `hidden_from_ai`, and no reply, summary or answer is written from it again. To have a summary written anew, delete its row.
- Links that were not in the chat are taken out of it, as in answers. It is sent as a message and not as instructions, because web pages have had a say in it.
- To check it: `npm run eval:compaction` fills the window twice with the real model and asks for facts and rules from the start. With `--print` it shows the summaries.

### Memory

`src/memory` keeps what Dolphin should still know in future chats: facts, rules, episodes, and reminders or tasks. Pinned facts, rules, what is due within a day and reminders that wait for a topic are in the instructions of every reply, in the chat and on a call. The model looks up the rest with `search_memory`.

- After each reply, and after each call, a job in the background saves new facts and rules. Another one reads the chat for episodes, 10 messages at a time, and `episode_progress` says how far it is. The summary of a long chat is not its concern, see above.
- With `REDIS_URL` the jobs run in BullMQ. Without it they run in the server, and those that are not done when it stops are lost. Either way a job is tried 3 times.
- `forget` deletes a memory only by its id. With a description it gives the closest ones, because a search always finds something. The messages it came from are hidden from the model at once, each with its question or answer. A job then finds what else says it: Pinecone, other messages, `chat_summaries`, calls and episodes. A call is about much else too, so only what is forgotten is taken out of its summary, and what was said word for word is deleted. The job waits for a call that goes on. `forgotten_memories` has it until all of that has worked, so a crash or a busy model only delays it.
- What Dolphin said is in the `steps` of a reply, and its `text` is mostly empty. Read it with `saidIn`.
- A reminder is posted and marked in one transaction, so it is neither lost nor sent twice. It waits while a reply is being written. Repeats follow the clock of the user (`repeat-rule.ts`). A task that needs approval asks when it is due, each time it repeats.
- Every 30 seconds the server looks for what is due. **A host that sleeps, like Prisma Compute, does not do that.** There, have something outside call `POST /reminders/due` every minute, such as a cron job. It needs no login, does only what is due and gives nothing back.
- Passwords, codes and card numbers are refused in code too (`secrets.ts`), whoever asks to save them.
- Pinecone finds facts, episodes and topic reminders by meaning. Postgres says with `needs_indexing` which of them it still has to get, and every 30 seconds the server sends those. So memories from before Pinecone was set up, and those that failed, get there by themselves. For a new index: `update memories set needs_indexing = true`.
- Finding a topic reminder does not make it done, because a search finds the closest memories however far off they are. Dolphin marks it with `update_reminder` when it tells the user.
- To check what is remembered after a reply, and when topic reminders come up: `npm run eval:memory`.
- Only Dolphin itself has the four memory tools, in the chat and on calls. Helpers and the writer of longer work get neither the tools nor the memories.
- The jobs count towards `LLM_REQUESTS_PER_MINUTE`, and let replies go first.

## Voice calls

The app opens a WebSocket to `/calls` and streams the microphone. Dolphin greets the user, listens, answers, and can be cut off at any moment. It has the memory and the tools of the chat, and two more: `sendToChat` and `endCall`.

```
app ── 16 kHz ──> CallGateway ──> Conversation ──> Sarvam: saaras:v4 hears
    <── 24 kHz ──     │               │  who has the floor
                      │               └──────────> runAgent("caller") ── sentence by sentence ──> bulbul:v4-flash speaks
                      └─ CallService ──> one message in chat_messages ──> its summary, after the call
```

`src/calls` does this. `conversation.ts` decides who speaks, and knows nothing of the network or the database.

- **A call is one message of the user** with `call_seconds`. `steps` holds what was said, and `text` is the summary once there is one. Both are for Dolphin only: the app gets the length and no words. So the chat, its summaries and longer work know of calls without a second table. It is saved with the first words of the user, belongs to one run as a reply does, and goes to the end of the chat when it is over.
- **Dolphin goes quiet first and decides after that.** Any sound of the user holds its voice. Words drop the rest, and a cough or a "hmm" lets it go on. What was cut off ends with "…" in `steps`, so the model knows what the user has heard.
- **How long to wait** after the user is quiet depends on how finished the words sound (`patienceMs`).
- **Answers begin after about 1.2 seconds**: 0.5 until the last words are there, 0.3 for the first sentence, 0.2 to 0.4 for its sound. The model does not think first in a call. With thinking, Sarvam needs several seconds.
- Each sentence is spoken as soon as it is written. The voice cannot be told to stop, so it is hung up on, and another line is opened at once.
- **The user can type while they talk.** Typed messages are answered in the chat as always, and that reply reads what was said so far. The call reads what was typed (`toChatNote`), and comes into the chat only when no reply is being written.
- **Dolphin speaks English until the user does not.** `languageToSpeak` looks at the last words of the user, and at what they asked for ("talk to me in Hindi"), and the model is told which language to use. When they go from Hindi to English, that is said again right after their last words (`askForEnglish`), or it goes on in Hindi. It is not there otherwise, because with it more tool calls go wrong.
- **The user chooses the voice** (`voices.ts`, Ishita at first) and its pace, and can change both during the call. The model knows if it speaks as a man or a woman, because Hindi verbs show it.
- **Dolphin talks as a friend would.** `CALLER` in `instructions.ts` says how. Two things the model does anyway are caught in code: sentences of a helpdesk ("What else can I do for you?") are not spoken, and a reply that only promises to do something, or says it is done when it is not, is asked once to do it (`promise.ts`).
- **A call has the same memory as the chat.** It is read again before each answer, so what is saved, moved or forgotten in the call counts at once. A reminder that comes during the call is said aloud as well as written into the chat. Once the summary is there, `onReplyFinished` has the jobs learn from what was said, as after a reply.
- Longer work goes on after the call. When it is done during the call, Dolphin says so as soon as nobody speaks.

| What could go wrong | What happens |
| --- | --- |
| The network of the user is gone | The app calls again for 18 seconds, with the same id. The server keeps the call for 20. |
| The server stops or crashes | The next one goes on with what was saved, or ends the call and writes its summary once the lease is over. |
| Sarvam hangs up | The line is opened again, and what was not said yet is said. After 5 breaks in a minute the call ends. |
| The user calls from another device | The first call ends. |
| Nobody speaks | After 30 seconds Dolphin asks once, and after 30 more it hangs up. It waits longer while something is under way or the user is muted. |

- `CALL_MINUTES_PER_DAY` limits what one user can cost. One call lasts at most an hour.
- Sound is never stored or logged. By default Sarvam may use what it gets to train its models, and keeps it for 30 days. **Turn that off in the account.**
- Each answer crosses to Sarvam in India three times, so the server should be close to it. `us-east-1` adds more than half a second to each.
- After a change to the instructions: `npm run eval:talk` has the real model answer what people say on calls, and counts wrong languages, long answers, helpdesk talk, and things it said it did but did not. `npm run eval:memory -- 3 call:` checks what is really saved and forgotten on a call.
- To check it: `npm run eval:call` calls with a real voice, see `.agents/skills/verify-dolphin/features/voice-calls.md`.

## Longer work

When a request needs real research, Dolphin says one line, such as "I am looking into internships", and the reply is over. The work goes on in the background, in several parts at once, while the user chats. The answer comes by itself as a message, one for each thing the user asked for. Meanwhile one line says what Dolphin is doing, however much it is, with Stop for all of it. The parts are never shown.

```
reply ── startWork ──> job ──> up to 4 research subtasks, at the same time
                                  └─ the last one to end adds the answer subtask
                                        └─ the writer ──> message in the chat, once no reply is open
```

`src/jobs` does this, with two tables and no queue service. A subtask that no run has, or whose lease ran out, is taken by the next server that looks: at once on the server that started it, and within 5 seconds on any other. Leases, saving and takeover work as they do for replies.

| What could go wrong | What happens |
| --- | --- |
| A reply is written again after a crash, and starts its work again | It finds its own job by `reply_id` and `number`. |
| The last parts end at the same moment | Everything that changes a job waits for one lock for each user, so one of them is the last. |
| The answer is delivered twice | It cannot be: the message has the id of its job. |
| The user is in the middle of a reply | The answer waits until that is done. It waits 2 minutes for a paused one, which then counts as stopped. |
| The user stops the work, or has the reply that started it written again | The subtasks are deleted, so their runs can save nothing more and end within 3 seconds. |
| A part fails | The answer is written from the others, and says what is missing. |
| The model is overloaded or away | The subtask is tried again every 30 seconds, 5 times. When even the answer cannot be written, the chat shows a failed reply that the user can try again. |
| A part takes too long | After 5 minutes the web tools tell it to finish. After 8 it is ended. |

- The model has two tools for this, `startWork` and `stopWork`. To change work, it stops it and starts it again. What is under way is part of its instructions in every step, so it needs no tool to ask, and does not have to trust what was said earlier.
- A reply ends as soon as it has started work. Otherwise Sarvam goes on to do that same work in the chat.
- Helpers get their brief and nothing else of the chat, and can only read. Links that no tool gave them are taken out of their briefs and reports.
- The writer gets the chat and the reports as plain text, and no tools. With the reports as a tool result, Sarvam called for more of them and wrote that call into the answer. Links that are in no report are taken out before the user sees them.
- One user can have 5 jobs at a time and 40 a day, and one server works on 6 subtasks at a time, taking users in turn (`MOST_JOBS`, `MOST_JOBS_A_DAY`, `RUNS_PER_SERVER`).
- `LLM_REQUESTS_PER_MINUTE` is what the plan of the model allows, for each server. Longer work uses 70% of it, so that replies always get through.
- To check it: `npm run eval:routing` (is the right work handed over), `eval:answers` (are the answers good), `eval:stress` (does every job answer once). `.agents/skills/verify-dolphin` drives all of it in a browser.
- Prisma Compute puts a server to sleep when no request is open. `waitUntil` keeps it awake while a reply or a subtask is worked on, so the user can close the app. It does nothing on other hosts.
- The app asks `GET /chat/work` every 3 seconds while something is under way. When `latestId` is a message it does not have, it loads the chat.
