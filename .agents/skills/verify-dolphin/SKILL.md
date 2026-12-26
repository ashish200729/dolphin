---
name: verify-dolphin
description: Launch and drive the real Dolphin (web app, chat server, model and web search) on ports and a database of its own, and capture proof that a change works. Use after any change to the chat, the agent runtime (server/src/agent-core), background work (server/src/jobs), their prompts, or the chat screen, and before saying such a change is done.
---

# Verify Dolphin

What a user touches is one chat, in `dolphin-app` (Expo, web and phones). Behind it are `server` (NestJS and Postgres), a language model and Exa. The scripts here run all of it with the real model on a throwaway database. The developer's own server on 3000, app on 8081 and database are never touched.

All paths below are from the root of the repository.

## Which check for which change

| Changed | Run | Takes | Costs |
| --- | --- | --- | --- |
| Anything in `server` | `cd server && npx tsc --noEmit -p . && npm test` | 20 s | nothing |
| `dolphin-app` | `cd dolphin-app && npx tsc --noEmit && npx expo lint && npm test` | 20 s | nothing |
| `src/jobs`, `chat.store.ts`, locks, leases | `eval:stress`, below | 10 s | nothing |
| Instructions, or the descriptions of tools | `cd server && npm run eval:routing -- 3` | 90 s | model only |
| `src/chat/summary.ts`, or the instructions of the summarizer | `cd server && npm run eval:compaction -- 3` | 2 min | model only |
| `src/memory`, or what the model is told about memory | `cd server && npm run eval:memory -- 3` | 1 min | model only |
| Instructions of helpers or of answers, the web tools | `cd server && npm run eval:answers -- /tmp/answers.md`, then **read the file** | 3 min | about $0.40 |
| `src/calls`, the instructions of the caller | launch, then `cd server && npm run eval:call`, and read what was said | 1 min a flow | about 3 rupees a flow |
| `src/connectors`, the mail tools | `npm test`, `npm run check:gmail`, then launch and `drive.mjs mail` | 2 min | model only |
| `src/files` | `npm test`, then launch and `drive.mjs files` | 30 s | almost nothing |
| What the user sees | launch, then `drive.mjs`, below | 1 to 5 min a flow | about $0.10 a flow |

`eval:stress` needs a real Postgres, because the one that `npm test` starts has a single connection:

```bash
createdb dolphin_stress
(cd server && TEST_DATABASE_URL=postgresql://localhost:5432/dolphin_stress npm run eval:stress)
dropdb dolphin_stress
```

The model does not do the same thing twice. Take a baseline before you change a prompt, use at least 3 rounds, and compare whole tables, not one case. As of 26 December 2026 `eval:routing -- 3` gets 66 to 68 of 69, `eval:answers` 6 of 6, and `eval:compaction -- 3` 30 of 30.

## Launch

```bash
.agents/skills/verify-dolphin/scripts/up.sh
```

It needs Postgres on localhost, Google Chrome, `npm install` done in `server` and `dolphin-app`, and `server/.env` with the `LLM_` and `EXA_` keys (in a worktree without it: `ENV_FILE=/path/to/.env`). It makes a database, starts the server on 3111 with its own sign-in (`server/evals/serve.ts`), the web app on 8099, and ends with the doctor. When the doctor says `ok` five times, it can be used.

The web app does not notice changes to the code. After one, run `down.sh` and `up.sh` again.

To run a second one at the same time: `PORT=3211 WEB_PORT=8199` for every script. Both share the model's limit of 60 requests a minute.

## Doctor

```bash
.agents/skills/verify-dolphin/scripts/doctor.sh
```

It only reads. Run it first whenever something looks off.

## Drive

```bash
node .agents/skills/verify-dolphin/scripts/drive.mjs work
```

Each run is a new user with an empty chat, and ends with `good` or `BROKEN` and that exit code. Flows: `work`, `several`, `stop`, `change`, `away`, `call`, `files`, `mail`. [features/](features/README.md) says what each proves. Run them one after another.

To drive it by hand, use these handles:

- Message box: label `Message Dolphin`. Send button: label `Send`.
- What Dolphin says: role `article`, name `Dolphin`. What the user said: role `article`, name `You`.
- Files: button `Attach photos and files`, and `Remove <name>` for each that waits in the message box.
- Longer work: role `button`, name `Stop: <what it is doing>`. There is one at most.

## Evidence

Screenshots and the server log go to `$TMPDIR/verify-dolphin-evidence`, or to `EVIDENCE`. Look at the screenshots: the script knows whether an answer came, not whether it is any good.

A proof uses the web app or the HTTP API as a user would, shows the state before and after, and uses the real model for anything about what the model does. `npm test` proves the machinery with a pretend model, and says nothing about prompts. A phone and the deployed server are not covered here. Say so when they matter.

To follow one piece of work, search the server log for the id of its job: `starts after`, `finished after`, `is answered`.

## Clean up

```bash
.agents/skills/verify-dolphin/scripts/down.sh
```

It stops the processes that `up.sh` started, by their ids, and drops the database. The evidence stays.
