import type { IncomingMessage, ServerResponse } from "node:http";

import { listen } from "./model-server.ts";

interface Account {
  id: string;
  user_id: string;
  status: string;
  callback: string;
}

export interface FakeMail {
  messageId: string;
  threadId: string;
  sender: string;
  to: string;
  subject: string;
  messageText: string;
  messageTimestamp: string;
  labelIds: string[];
  attachmentList?: { filename: string }[];
  payload?: { headers: { name: string; value: string }[] };
}

export interface ToolRequest {
  tool: string;
  version: string;
  user_id: string;
  connected_account_id: string;
  arguments: Record<string, unknown>;
}

const NOT_FOUND = { error: { message: "Not found", code: 1, slug: "x", status: 404, request_id: "r" } };

export const TO_RAVI = [{ name: "To", value: "ravi@example.com" }];

type Answer = (request: ToolRequest, response: ServerResponse) => boolean | undefined;

/**
 * Stands in for Composio and the Gmail behind it. Its answers have the shape that the real ones have in the
 * version that we use. `/agree/<account>` is the page where the user agrees.
 */
export async function startComposio(address = "asha@gmail.com") {
  const accounts = new Map<string, Account>();
  const requests: ToolRequest[] = [];
  const mails: FakeMail[] = [];
  /** What proves that a user agreed, and to which account. */
  const proofs = new Map<string, string>();
  const state = { address, proofs, draftHeaders: TO_RAVI as typeof TO_RAVI | undefined, answer: undefined as Answer | undefined, mails, accounts, requests, url: "", stop: () => {} };
  let made = 0;

  const run = (request: ToolRequest): unknown => {
    const { tool, arguments: input } = request;
    const inThread = mails.filter(({ threadId }) => threadId === input.thread_id);
    switch (tool) {
      case "GMAIL_GET_PROFILE":
        return { emailAddress: state.address, historyId: "1", messagesTotal: mails.length, threadsTotal: 1 };
      case "GMAIL_FETCH_EMAILS":
        return { messages: mails.slice(0, Number(input.max_results)), nextPageToken: "", resultSizeEstimate: mails.length };
      case "GMAIL_FETCH_MESSAGE_BY_THREAD_ID":
        return { messages: inThread, threadId: input.thread_id };
      case "GMAIL_LIST_LABELS":
        return { labels: [{ id: "INBOX", name: "INBOX", type: "system" }, { id: "TRASH", name: "TRASH", type: "system" }, { id: "Label_7", name: "Bills", type: "user" }] };
      case "GMAIL_CREATE_EMAIL_DRAFT":
      case "GMAIL_UPDATE_DRAFT":
        return { id: "draft-1", message: { id: "m-draft", threadId: "t-draft" } };
      case "GMAIL_GET_DRAFT":
        return { id: input.draft_id, message: { to: "ravi@example.com", subject: "Hello", messageText: "Hi", payload: state.draftHeaders && { headers: state.draftHeaders } } };
      case "GMAIL_MODIFY_THREAD_LABELS":
        return { success: true };
      default:
        return { id: `sent-${requests.length}`, threadId: "t-sent" };
    }
  };

  const server = await listen(async (incoming: IncomingMessage, response) => {
    let body = "";
    for await (const chunk of incoming) body += chunk;
    const input = body ? JSON.parse(body) : {};
    const { pathname } = new URL(incoming.url ?? "/", state.url);
    const [, kind, id, action] = /^\/(?:api\/v[\d.]+\/)?([^/]+)(?:\/([^/]+))?(?:\/([^/]+))?/.exec(pathname) ?? [];
    const send = (value: object, status = 200) => {
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify(value));
    };

    if (kind === "agree" && id) {
      const account = accounts.get(id);
      if (!account) return send({}, 404);
      account.status = "ACTIVE";
      response.writeHead(302, { location: `${account.callback}&status=success&connected_account_id=${id}` });
      return response.end();
    }
    if (kind === "auth_configs") {
      const config = { id: "ac_test", uuid: "1", name: "Gmail", type: "default", status: "ENABLED", is_composio_managed: true, auth_scheme: "OAUTH2", credentials: {}, managed_app_id: "app", no_of_connections: 0, toolkit: { slug: "gmail", logo: "" }, restrict_to_following_tools: [], expected_input_fields: [] };
      return send({ items: [config], next_cursor: null, total_pages: 1, current_page: 1, total_items: 1 });
    }
    if (kind === "connected_accounts") {
      if (id === "link") {
        const accountId = `ca_${++made}`;
        accounts.set(accountId, { id: accountId, user_id: input.user_id, status: "INITIATED", callback: input.callback_url });
        return send({ link_token: "lk", redirect_url: `${state.url}/agree/${accountId}`, expires_at: "", connected_account_id: accountId }, 201);
      }
      if (id === "complete_auth") {
        const accountId = proofs.get(input.session_uri);
        // It is good for one time, and only for who began.
        if (!accountId || accounts.get(accountId)?.user_id !== input.user_id) return send(NOT_FOUND, 404);
        proofs.delete(input.session_uri);
        return send({ connected_account_id: accountId, toolkit_slug: "gmail" });
      }
      if (!id) return send({ items: [], next_cursor: null, total_pages: 1, current_page: 1, total_items: 0 });
      const account = accounts.get(id);
      if (!account) return send(NOT_FOUND, 404);
      if (incoming.method === "DELETE") accounts.delete(id);
      if (action === "revoke") return send({ revoked_tokens: [], connected_account: { id, status: "REVOKED" } });
      if (incoming.method === "DELETE") return send({ success: true });
      return send({
        id, user_id: account.user_id, status: account.status, status_reason: null, is_disabled: false,
        toolkit: { slug: "gmail" }, auth_config: { id: "ac_test", auth_scheme: "OAUTH2", is_composio_managed: true, is_disabled: false },
        created_at: "2026-12-26T00:00:00Z", updated_at: "2026-12-26T00:00:00Z", data: {}, params: {}, state: { authScheme: "OAUTH2", val: { status: account.status, access_token: "REDACTED" } }, test_request_endpoint: "",
      });
    }
    if (kind === "tools" && id === "execute" && action) {
      const request = { ...input, tool: action } as ToolRequest;
      requests.push(request);
      if (state.answer?.(request, response)) return;
      return send({ data: run(request), successful: true, error: null, log_id: "log" });
    }
    if (kind === "tools" && id) {
      return send({ slug: id, name: id, description: "", toolkit: { slug: "gmail", name: "Gmail", logo: "" }, version: "20261216_01", available_versions: ["20261216_01"], input_parameters: { type: "object", properties: {} }, output_parameters: { type: "object", properties: {} }, tags: [], scopes: [], no_auth: false, is_deprecated: false });
    }
    return send({ error: { message: `No ${pathname}`, code: 1, slug: "x", status: 404, request_id: "r" } }, 404);
  });
  Object.assign(state, { url: server.url, stop: server.stop });
  process.env.COMPOSIO_BASE_URL = server.url;
  process.env.COMPOSIO_API_KEY = "test-key";
  delete process.env.COMPOSIO_GMAIL_AUTH_CONFIG_ID;
  return state;
}
