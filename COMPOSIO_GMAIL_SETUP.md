# Dolphin Gmail & Composio Setup Guide

This guide documents the complete, reproducible setup for connecting Gmail to Dolphin through **Composio** (with your own **Google Cloud OAuth app**), including local tunneling, webhook verification, environment variables, testing, and troubleshooting for every real issue encountered during setup.

> **Why this setup works for future connectors too:** The same Google Cloud OAuth app (Client ID & Client Secret) can be reused later for **Google Calendar** and **Google Drive**—just enable the new API in Google Cloud Library and add its scopes.

---

## 1. Prerequisites

Before starting, make sure you have:
- A Google account (personal `@gmail.com` for testing)
- A [Composio](https://app.composio.dev) account
- Node.js 22+ installed
- The Dolphin repo installed (`npm install` done in `server/` and `dolphin-app/`)
- Existing Supabase + Redis + LLM env vars already configured in `server/.env`

---

## 2. Expose Your Backend Over Public HTTPS (Required)

Composio's **OAuth user verification** redirect and **webhook** require a public **HTTPS** URL. They **cannot** reach `http://localhost:3000`, and a physical phone cannot reach your laptop's `localhost`.

### Option A: Local development (tunnel)
Keep your backend running on port `3000`:
```powershell
cd server
npm run dev
```

In a **second terminal**, start a free HTTPS tunnel:
- **Cloudflare Tunnel (no account required):**
  ```powershell
  cloudflared tunnel --url http://localhost:3000
  ```
- **ngrok:**
  ```powershell
  ngrok http 3000
  ```

Copy the generated `https://...` URL (without a trailing slash). This is your `PUBLIC_BACKEND_URL`.

> **Note:** Free temporary tunnels generate a new URL each time you restart them. Whenever the tunnel URL changes, update:
> 1. `PUBLIC_BACKEND_URL` in `server/.env`
> 2. **OAuth user verification** URL in Composio
> 3. **Webhook** URL in Composio

### Option B: Production (Render)
Deploy the NestJS backend (`server/`) to Render and use your permanent HTTPS URL (e.g. `https://dolphin-api.onrender.com`).

---

## 3. Google Cloud Console Setup (Custom OAuth)

> **Why use your own Google Cloud OAuth app?**  
> Google classifies `https://www.googleapis.com/auth/gmail.modify` as a **restricted scope**. Composio-managed OAuth apps can trigger Google's **"Google blocked this app"** screen on restricted scopes. Using your own Google Cloud OAuth app in **Testing mode** avoids this block for up to **100 test users** with no Google verification required, and shows **Dolphin** on Google's consent screen instead of Composio.

### Step 3.1 — Create a project & enable Gmail API
1. Go to [Google Cloud Console](https://console.cloud.google.com/).
2. Create a new project (e.g. `dolphin-connectors`).
3. Go to **APIs & Services → Library**.
4. Search for **Gmail API**, open it, and click **Enable**.

### Step 3.2 — Configure the OAuth Consent Screen
1. Go to **APIs & Services → OAuth consent screen** (or **Google Auth Platform → Audience / Branding**).
2. User type: select **External**.
3. Fill in:
   - **App name:** `Dolphin`
   - **User support email:** your email
   - **Developer contact email:** your email
4. Keep the publishing status as **Testing** (do not publish yet—Testing mode avoids Google verification for hackathon/dev use).
5. Go to **Audience → Test users** and add every `@gmail.com` account that will connect (your account, teammates, demo account).
6. Go to **Data Access / Scopes** and add these exact three scopes:
   ```text
   openid
   email
   https://www.googleapis.com/auth/gmail.modify
   ```
   Do **not** add `https://mail.google.com/` (overly broad).

### Step 3.3 — Create OAuth Client ID
1. Go to **APIs & Services → Credentials**.
2. Click **Create Credentials → OAuth client ID**.
3. Application type: **Web application**.
4. Name: `Dolphin Composio`.
5. Under **Authorized redirect URIs**, add the callback URL shown in Composio when creating a custom OAuth auth config:
   ```text
   https://backend.composio.dev/api/v3/toolkits/auth/callback
   ```
   *(If Composio's dashboard shows `https://backend.composio.dev/api/v1/auth-apps/add` instead, add the exact URI displayed in your Composio dashboard.)*
6. Leave **Authorized JavaScript origins** empty.
7. Click **Create** and copy your:
   - **Client ID**
   - **Client Secret**

---

## 4. Composio Dashboard Setup

Go to [app.composio.dev](https://app.composio.dev) (or [platform.composio.dev](https://platform.composio.dev)).

### Step 4.1 — Create separate projects for `dev` and `prod`
1. Open the **Projects** dropdown.
2. Create **two projects**:
   - `dolphin-dev` (for local development + tunnel)
   - `dolphin-prod` (for Render deployment)
3. Select `dolphin-dev` and complete Steps 4.2–4.6. Repeat later for `dolphin-prod`.
4. Copy the project API key from **Project Settings → API Keys**:
   - Never put this key in `dolphin-app/.env` or commit it to Git.
   - Store it only in `server/.env` as `COMPOSIO_API_KEY`.

### Step 4.2 — Disable payload log storage (Zero Data Retention)
1. Go to **Project Settings → General**.
2. Find **Log storage** (also labeled **Zero Data Retention / ZDR**).
3. Select **Don't store data** (or toggle **ZDR** on) and save.
   - *If your dashboard requires an org-level toggle, check **Organization Settings → Billing → Add-ons**.*
   - This prevents email bodies, subjects, and tool arguments from being saved in Composio's logs.

### Step 4.3 — Create the Gmail Auth Config
1. In the left sidebar, go to **Auth Configs**.
2. Click **Create Auth Config**.
3. Select **Gmail** → **OAuth2**.
4. Choose **Use your own developer app** (Custom OAuth) and paste your **Client ID** and **Client Secret** from Step 3.3.
   *(If testing Composio-managed OAuth instead, see Troubleshooting if Google blocks it.)*
5. Under **Scopes**, make sure **only** these three are checked:
   - `openid`
   - `email`
   - `https://www.googleapis.com/auth/gmail.modify`
6. Save and copy the **Auth Config ID** (starts with `ac_...`).

### Step 4.4 — Configure OAuth User Verification (Callback Identity Verifier)
This prevents authorization-link hijacking (where one user sends their connect link to another user).
1. Go to **Project Settings → Configuration** (security/behavior settings).
2. Find **OAuth user verification** and click **Set**.
3. Enter your public verifier endpoint:
   ```text
   https://<your-public-backend-url>/connectors/verify
   ```
   Example (dev): `https://abc123.trycloudflare.com/connectors/verify`  
   Example (prod): `https://dolphin-api.onrender.com/connectors/verify`
4. Save.

### Step 4.5 — Add Webhook Subscription (Connection Expiry)
1. Go to **Webhooks** (under **Project Settings → Webhooks** or sidebar **Triggers / Webhooks**).
2. Click **Add Webhook / Create Subscription**.
3. Set the URL to:
   ```text
   https://<your-public-backend-url>/webhooks/composio
   ```
4. Select **V3** payload format if prompted.
5. Enable event:
   - `composio.connected_account.expired`
6. Save and copy the **Signing Secret** (`COMPOSIO_WEBHOOK_SECRET`).

*(Webhooks are optional while doing your very first local send test, but required for automatic expiry handling and reconnect notifications.)*

### Step 4.6 — Pin the Gmail Toolkit Version
1. Go to **Toolkits → Gmail**.
2. Check the **Versions** dropdown and pick a concrete **dated snapshot** (e.g., `20260401_00`—never `latest`).
3. Put that exact version string in `COMPOSIO_GMAIL_TOOLKIT_VERSION`.

---

## 5. Server Environment Variables (`server/.env`)

Generate a 32-byte base64 encryption key (used to AES-256-GCM encrypt pending approval snapshots and cached reads):
```powershell
node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
```

Fill in these variables in `server/.env` (template in [server/.env.example](file:///c:/dev/dolphin/dolphin/server/.env.example)):

```env
# --- Connectors (Gmail through Composio) ---
COMPOSIO_API_KEY=<project API key from Step 4.1>
COMPOSIO_GMAIL_AUTH_CONFIG_ID=<ac_... from Step 4.3>
COMPOSIO_GMAIL_TOOLKIT_VERSION=20260401_00
COMPOSIO_WEBHOOK_SECRET=<signing secret from Step 4.5>
CONNECTOR_ENCRYPTION_KEY=<generated 32-byte base64 key>
PUBLIC_BACKEND_URL=https://<your-tunnel-or-render-url>

# For local WEB testing (use whatever port Expo web runs on):
CONNECTOR_APP_RETURN_URL=http://localhost:8081/connections
# For MOBILE (Android / iOS) testing, switch to:
# CONNECTOR_APP_RETURN_URL=dolphin://connections

# Required in production when serving web:
WEB_APP_URL=https://<your-deployed-web-app-url>
```

> **Production note:** Store `CONNECTOR_ENCRYPTION_KEY` in a managed key service / secret manager (e.g., Google Cloud KMS) and never reuse the dev key in production.

---

## 6. Database Schema & Verification

The connector tables (`connections`, `connection_attempts`, `pending_actions`, `connector_settings`, `audit_log`) and `source_connection_id` columns on `chat_messages` and `reminders` are defined in [contract.prisma](file:///c:/dev/dolphin/dolphin/server/src/prisma/contract.prisma).

If setting up a fresh database:
```powershell
cd server
npm run contract:emit
npm run db:update
```

Ensure **Row-Level Security (RLS)** is enabled with no public client policies on all 5 connector tables so they cannot be read/written through Supabase's public anon API:
```sql
ALTER TABLE public.connections ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.connection_attempts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.pending_actions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.connector_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.audit_log ENABLE ROW LEVEL SECURITY;
```

Verify architecture boundaries, types, build, and unit tests:
```powershell
cd server
npm run check:boundaries
npx tsc --noEmit
npm run build
npx tsx --test src/connectors/connectors.spec.ts

cd ..\dolphin-app
npx tsc --noEmit
```

---

## 7. Running & Live Smoke Test Checklist

1. Start the backend (`cd server; npm run dev`).
2. Start your tunnel (if running locally).
3. Start the app (`cd dolphin-app; npm run web` or Android/iOS build).
4. Open **Connections** in Dolphin and click **Connect Gmail**:
   - Sign in with a test `@gmail.com` account (added to **Test users** in Google Cloud).
   - If using your own unverified Testing-mode app, click **Continue** on *"Google hasn't verified this app"*.
   - Confirm redirect back to Dolphin activates the connection (**Connected** badge).
5. Run these end-to-end checks in Chat:
   - **Read:** *"Read my most recent email."* (runs directly, no approval needed)
   - **Search:** *"Find unread emails from this week."* (runs directly)
   - **Send (approval):** *"Send an email to `<test-recipient>` saying hello."*
     - Confirm an **inline approval card** pops up above the chat composer (also visible on `/approvals`).
     - Tap **Approve** and verify the email arrives.
   - **Reject:** Request another send and tap **Reject** — confirm nothing is sent and a cancellation note appears in chat.
   - **Reply with CC/BCC:** Verify recipients and quoted message context on the approval card.
   - **Forward with attachment:** Confirm attachment filename is listed on the approval card and the original file is carried over.
   - **Trash / Spam / Bulk (>1 item):** Confirm each requires explicit approval.
   - **Disconnect:** Click **Disconnect** and verify the connection disappears from Composio Dashboard → **Connected Accounts**.
6. Open **Composio Dashboard → Logs** and confirm no email bodies, subjects, or tool payloads are stored.

---

## 8. Troubleshooting (Issues We Hit & How They Were Fixed)

| Symptom | Cause | Fix |
|---|---|---|
| **"Google blocked this app"** after picking account | Google blocks restricted scope `gmail.modify` on unverified/managed apps or Workspace accounts. | Switch Composio Auth Config to **Custom OAuth** using your own Google Cloud app in **Testing mode** with your Gmail added under **Test users**. |
| Consent screen progress bar hangs forever after clicking **Continue** | Browser shields/adblocker (e.g., Brave Shields) blocking Google's OAuth redirect JS, or stale partial access grant. | Disable Brave Shields on `accounts.google.com` or use **Chrome/Edge**. Also remove stale `composio.dev` access at [myaccount.google.com/permissions](https://myaccount.google.com/permissions). |
| Console error: `Failed to launch 'dolphin:' because the scheme does not have a registered handler.` | OAuth succeeded and `/connectors/verify` redirected to `dolphin://connections`, which desktop browsers cannot open. | Set `CONNECTOR_APP_RETURN_URL=http://localhost:<expo-web-port>/connections` in `server/.env` while testing on web. Switch back to `dolphin://connections` for mobile. |
| Red banner: **"Required permissions were not granted."** | Google returns `https://www.googleapis.com/auth/userinfo.email` instead of literal `email` in the granted scope list. | Fixed in [connection.service.ts](file:///c:/dev/dolphin/dolphin/server/src/connectors/platform/connection.service.ts) via `normalizeScope()`. |
| Agent replies *"I cannot read or send email yet"* even though Gmail is connected | Old instruction text in `instructions.ts` conflicted with the new `email_*` tools. | Fixed in [instructions.ts](file:///c:/dev/dolphin/dolphin/server/src/agent-core/runtime/instructions.ts). |
| **Disconnect** button showed `Disconnecting…` right after connecting | UI shared a single `isBusy` flag for both connect and disconnect. | Fixed in [connections.tsx](file:///c:/dev/dolphin/dolphin/dolphin-app/src/app/(app)/connections.tsx) using `busyAction: 'connecting' \| 'disconnecting' \| null`. |
| Label shows `connected-account` or `Gmail account` | Composio's `connectedAccounts.get()` may omit the email field from `state.val`. | [composio.gateway.ts](file:///c:/dev/dolphin/dolphin/server/src/connectors/gateway/composio/composio.gateway.ts) now checks `state.val`, `params`, `data`, and decodes `id_token` if present; falls back cleanly to `Gmail account`. |
