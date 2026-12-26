# Dolphin App

An Expo Router application.

## Getting started

Install dependencies and start the development server:

```bash
npm install
npx expo start
```

Application screens and navigation are in `src/app`.

| Address | Web | iOS and Android |
| --- | --- | --- |
| `/` | Landing page, for everyone | Opens the chat |
| `/chat` | Chat, once signed in | Chat, once signed in |
| `/tasks`, `/memory`, `/connections` | What each will do. None of them works yet | Same |
| `/settings` | Account, light or dark, and whether Dolphin moves | Same |
| `/login` | Sign in, or sign up with `?mode=sign-up` | Same |

A file that ends in `.web.tsx` replaces the file with the same name on the web, and stays out of the
apps. The landing page is `src/components/home-screen.web.tsx` and `src/components/landing`.

- The tasks and replies it shows are real ones, only cut shorter (`tasks.ts`). To change one, give the
  task to Dolphin and copy what it says.
- A task typed there stays in the browser (`src/lib/first-task.ts`) and waits in the message box after
  the visitor has signed in.
- The sea in the hero is `sea.ts`, and what stands behind it is `scenery.ts`: a sun by day, and a moon
  and a lighthouse beam in the dark theme. All of it rests while it is paused, off the screen, or not wanted.
- Its headlines are set in Newsreader, which is only for large sizes. Everything else is Instrument Sans.

`npx expo export --platform web` writes each page as HTML to `dist`. Set `EXPO_PUBLIC_SITE_URL` first, so
shared links show `public/og.jpg`. The host must serve `/chat` from `chat.html`, the other pages in the
same way, and unknown addresses from `+not-found.html`.

## Chat

Each user has one chat, and the server holds it. The app keeps what the server last said, and shows
the changes it has not confirmed on top. A change that fails is taken away again.

- `src/lib/chat/session.ts` is the chat without any React: sending, pausing, trying again, older
  messages. `use-chat.ts` connects it to the screen, and to the app opening and closing.
- `changes.ts` says what each change does to the chat, and nothing else does.
- `follow.ts` listens to a reply while it is written. It reconnects by itself, and asks once a second
  when a host holds streams back.
- Every request can be sent twice without doing anything twice, because the app picks the ids.
- A reply comes as messages do: in bubbles, one after another. `bubbles.ts` splits its text, with a list
  or a quote in the bubble of the words before it, and tables and code on cards of their own.
- Models are fast, and a whole reply is often there within a second. So `use-seated.ts` gives all bubbles
  that are ready their places in one step, the chat is scrolled once, and `cascade.ts` only decides when
  each may be seen. They fade in on the UI thread, in places that no longer move. **Do not animate the
  size or place of a bubble, or of what stands next to it**: on a phone that is what looks broken.
- A long bubble is shown before it is whole and flows on (`reveal.ts`), so nobody waits for it.
- A reply that is longer than the screen stops at the question, to be read from its start (`settle` in
  `thread.tsx`).
- Under the last bubble a small Dolphin says what it is doing (`activity.tsx`). It fades out before a
  bubble takes its place, and never travels. Give a new tool its words in `labels.ts`; what a call is
  about, such as the place, comes from the server, and so does how much text came before it. What it did
  can be looked up beside the reply.
- `src/lib/markdown` reads a reply while it grows. It closes what is half written, so stars, brackets and
  pipes never show, and reads finished blocks only once.
- On other screens Dolphin's name says how far the reply is, and leads back to the chat.
- The round button in the message box is the only control of a reply: send, pause or resume. It stays
  away while there is nothing to do.
- The message box floats over the chat (`components/ui/glass.tsx`: Liquid Glass from iOS 26, frosted on
  the web, a card on Android and older iPhones). In the apps it and the chat move with the keyboard on
  the UI thread, in `components/keyboard`. Do not use `KeyboardAvoidingView` there: the chat would trail behind.
- A message that is sent rises from under the send button and grows to its size, in one soft movement
  with the chat that makes room for it (`take-off.tsx`, with its own version for the web). The marks in
  the menu and the settings flow like liquid (`LiquidPill`).

`npm test` runs the tests of the chat, of growing Markdown, of how Dolphin moves and of the spring that
sent messages rise on.

## Photos and files

A message can have up to 10 photos and files. Dolphin reads photos, PDFs, Word, Excel, PowerPoint and text files.

- **On the web** they can be dropped anywhere in the window, on every screen (`shell/drop-zone.web.tsx`), pasted into
  the message box, or picked with the plus button. **In the apps** the plus button offers Photos, Camera and Files.
- `src/lib/attachments/draft.ts` is what waits in the message box, without any React. Each file goes to the server as
  soon as it is picked. A message that is sent before its files have arrived waits for them, and then goes by itself.
- `prepare.ts` makes every photo a JPEG of at most 2048 pixels on the device, which also takes out where it was taken.
  `pick.ts` opens the pickers. Both have their own version for the web.
- `file-kind.ts` refuses what can never be read before anything is uploaded. The server looks at the file itself and
  has the last word. Both know the same limits.
- `pictures.ts` says where a picture in the chat is shown from: the device that sent it already has it.
- The pickers work in Expo Go. **The apps need a new build for them**, because their permissions are in `app.json`.

## Voice calls

The button in the empty message box calls Dolphin. The label under Dolphin becomes the call: it grows into a small
pill with the time, Voice, Mute and End, on every screen, and the user goes on typing meanwhile.

- `src/lib/call/session.ts` is the call without any React: it opens the microphone, connects, and calls again
  when the line breaks. Who may speak is decided on the server.
- `call-pill.tsx` is all there is to see of a call, and `morph.tsx` lets the label flow from one size to the next.
- Dolphin has the voice of Ishita until the user picks another of the six, and how fast it speaks, in Settings or with the Voice button during a call.
  `src/lib/call/voices.ts` has the list, and the server has the same ids in its own `voices.ts`. A new voice needs
  a sample in `assets/voices` too. The choice stays on the device.
- `audio-device.ts` plays and records on phones with `react-native-audio-api`, and `audio.web.ts` in browsers.
  Both ask the device to take Dolphin's voice out of what the microphone hears. **After a change to its version
  or its settings in `app.json`, the apps need a new build.**
- **Expo Go does not have that library**, so `audio.ts` loads it only when a call starts, and `sample.ts`
  when a sample is played. Never import it at the top of a file that a screen needs: where it is missing, the
  import alone breaks every screen. In Expo Go `audio-expo-go.ts` does
  the job with `expo-audio`. That cannot listen and speak at once, so the microphone rests while Dolphin speaks,
  and a tap on Dolphin cuts it off. `package.json` keeps `expo-audio` out of the apps we build.
- The same goes for phones before Android 12, which have no echo cancellation for this.
- Nothing that is said is shown. The chat shows how long the call was, and Dolphin remembers what it was about.
- Google Play asks why the app uses a microphone service: the call goes on while the user looks at another app.

## Around every screen

`src/components/shell` stands around the screens in `src/app/(app)`. They stay in place while another
one shows, so the chat keeps its position, its draft and the reply it is following.

- **Dolphin** is at the top. `src/components/dolphin/body.ts` draws a pose as dots, and `swim.ts` decides
  how it moves: it circles while it thinks, swims while it writes, sleeps while a reply is paused, and
  looks around without a connection. It flips when a reply is done, and otherwise does a trick now and
  then, or when it is tapped. In the apps both run on the UI thread, so every function they call needs
  `'worklet'`.
- **The menu** is only words in the margin from 1210px, where it can stay open without asking to be
  looked at. Below that it lies on a card over the chat (frosted on the web), and below 768px it is a
  whole screen that follows a finger from the left. What scrolls sideways itself, such as wide code, goes
  first (`SideScroller`).
- `src/lib/preferences.ts` keeps the choices from the settings on the device.

To add a screen, put it in `src/app/(app)`, list it in its `_layout.tsx` and in `shell/sections.ts`.

## Styling

Styles use [Uniwind](https://docs.uniwind.dev), which runs Tailwind CSS v4 on iOS, Android and web.

- Colours, corners, shadows and easing are in `src/global.css`, with each colour once for light and
  once for dark. Use classes such as `bg-card` and `text-foreground` instead of colour values.
- Build screens from the components in `src/components/ui`. They add no UI or icon library.
- Icons are drawn on a 16px grid with one 1.5px line, in `icon-paths.ts`. Draw a new one the same way.
- Buttons are flat pills, or circles when they hold only an icon. Fields have a 10px corner.
- `motion.tsx` holds the movements that are used in more than one place: `Appear`, `Swap`, `Reveal`,
  `Press`, `LiquidPill` and `TravelDot`.
  Movement answers a touch or explains a change, and all of it stops when someone prefers less motion.
  The landing page's own is in `landing.css`.
- An error has a title that says what happened and advice that says what to do (`Message`).
- Write full class names. Tailwind cannot find names that are put together at runtime.
- In shared components, start hover, focus-visible, transition and reduced motion classes with `web:`.
  Native ignores the media query and would apply them all the time.
- `text-muted-foreground` is too light for small text on the background. Use it on cards, for icons, or
  from 24px up. Use `text-soft-foreground` elsewhere.

`src/uniwind-types.d.ts` is generated by Metro. Commit it when the themes change.

Uniwind plugs into Metro, so its version is pinned. Before an Expo upgrade, check that Uniwind supports
the new SDK.

## Landing page

It claims only what Dolphin does today. When the agent learns something new, move it from `NEXT` to
`TODAY` in `what-is-next.tsx`. The paintings are CC0 from the Cleveland Museum of Art, and the footer
credits them. The font is Instrument Sans, under the licence in `public/fonts/OFL.txt`.
