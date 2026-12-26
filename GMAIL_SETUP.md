# Set up Gmail

Dolphin reaches Gmail through [Composio](https://composio.dev), which signs the user in at Google and keeps the keys.

## On your computer

1. In Composio, open **Settings → API Keys** and copy the key.
2. Put it in `server/.env`:

   ```env
   NODE_ENV=development
   COMPOSIO_API_KEY=your-key
   ```

3. Restart the server, open **Connections** in the app and tap **Connect**.

That is all. You need no tunnel, no webhook, no Google Cloud project and no auth config: the server finds the one that Composio manages for Gmail, or makes it. A phone on the same network works too.

## In production

Use a second Composio project, with its own key.

| On the server | Why |
| --- | --- |
| `COMPOSIO_API_KEY` | The key of the production project |
| `WEB_APP_URL` | Where the web app is, such as `https://dolphin.example`. Users are only sent back there or to the phone app |

In Composio, set **Settings → General → Configuration → OAuth user verification** once, to `https://<your server>/connectors/verify`.

This address stops an attack: someone starts to connect Gmail, sends the link to another person, and gets that person's mailbox when they agree. With it, Composio proves who agreed. Without it, Dolphin still works, but only connects the address that the user signs in to Dolphin with, because that needs no proof.

Leave it empty in the project that you use on your computer, because Composio only takes public addresses.

## Before many people use it

- **The name Composio.** Google shows it when the user agrees. To show Dolphin there, make your own Google app, have Google verify it, add it in Composio as an auth config for Gmail, and set `COMPOSIO_GMAIL_AUTH_CONFIG_ID`.
- **What Composio keeps.** It logs what goes through it, mails included, for up to a year. Zero data retention is a paid setting of the project, and for the app that Composio manages it needs their Enterprise plan. Say so in your privacy policy.
- **Limits.** Each search, mail and change is one call. New mail alerts take 48 a day for each user who turns them on.

## When something is wrong

| What you see | What to do |
| --- | --- |
| "Not set up on this server" | `COMPOSIO_API_KEY` is empty, or the server was not restarted |
| "Connections are not set up on this server" after a tap | Composio refuses the key |
| "This app is blocked" at Google | Google does not let that account use the Composio app. Use your own Google app |
| "For your safety, connect the address you sign in with" | Production without the address above |
| Something about Gmail stopped working after `GMAIL_VERSION` was raised | `cd server && npm run check:gmail` compares our calls with Composio's. It reads no mail |
