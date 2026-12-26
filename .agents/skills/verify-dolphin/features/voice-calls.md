# Voice calls

The user calls Dolphin and talks with it. Nothing that is said shows up in the chat, except what they ask to have there. After the call the chat has one message with its length. Dolphin has notes of what was said, so the user can ask.

## Sub-features

- `agree`: before the first call, the label under Dolphin opens and says where the voice goes.
- `pill`: during a call that label shows the time, with Voice, Mute and End. The rest of the screen stays as it is.
- `type`: the user goes on typing during the call. Those answers come in the chat, and each side knows of the other.
- `greet`: Dolphin picks up and speaks first, in English, and not always with the same words.
- `voice`: six voices, Ishita at first, and three paces, in Settings and behind the Voice button of the pill. During a call the change is heard at once.
- `talk`: it answers in the language of the user, in a sentence or two.
- `cut-in`: it goes quiet within half a second when the user speaks, and goes on after a cough or a "hmm".
- `send`: "send it to the chat" puts a message there during the call.
- `research`: longer work comes to the chat, and Dolphin brings it up on the line.
- `knows`: it knows the pinned facts, rules and reminders of the user, and looks up the rest, as in the chat.
- `remind`: "remind me at six" sets a reminder that is on the Tasks screen, and one that comes during the call is said aloud.
- `forget`: what the user has forgotten in a call is gone from the Memory screen, and from the notes of that call.
- `learns`: facts that were said in a call are on the Memory screen shortly after it.
- `goodbye`: Dolphin hangs up when the user says bye, also when the model forgets to.
- `after`: one message, at the end of the chat, with the length and nothing else. A call without a word leaves none.
- `remembers`: asked in the chat what the call was about, Dolphin knows.
- `lost`: the line comes back by itself, and Dolphin still knows what was said.

## How to get to it (user POV)

- The button in the message box, while it is empty. During a call it hangs up.

## Driving it

Preconditions: `up.sh`, and an `LLM_API_KEY` of Sarvam. `drive.mjs call` also needs `say` of macOS and ffmpeg.

- `drive.mjs call` covers `voice`, `agree`, `pill`, `type`, `send`, `goodbye`, `after` and `remembers` in a browser. `WIDTH`, `HEIGHT` and `THEME=dark` change the screen.
- `cd server && npm run eval:call -- [talk|weather|cutIn|research|note|remembers|lost]` calls the server with a voice, without the app. It covers the rest, and says how long each answer took. Look at what was said: it cannot judge that.
- `cd server && npm run eval:talk -- [rounds] [name]` checks how Dolphin talks, in words only. On 26 December 2026 56 of 63 answers were good: none in the wrong language, none that claimed something it had not done, 3 a little long, and 4 with a helpdesk sentence, which the server does not speak.
- `src/calls/conversation.spec.ts` covers every way the floor can change hands, without waiting for it.

## Gotchas

- A headless Chrome on macOS never gets the microphone, so the flow gives the page a recording instead. Echo cancellation and the real microphone need a person with a device.
- The app for phones needs a new development build, because the sound of a call is native code. Simulators have no echo cancellation.
- In Expo Go calls work with what Expo has: the microphone rests while Dolphin speaks, and a tap on Dolphin cuts it off.
- As of 26 December 2026 half of the answers begin within 1.3 seconds, on a Mac in India with the server beside it.
