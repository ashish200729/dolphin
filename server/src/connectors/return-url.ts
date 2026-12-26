/** Anything else is treated as if everyone could reach it, so forgetting to say so is safe. */
export function isDevelopment(): boolean {
  return process.env.NODE_ENV === "development";
}

/** Where the web app is, for everyone. */
export function webAppUrl(): string {
  return (process.env.WEB_APP_URL ?? "").trim().replace(/\/+$/, "");
}

/**
 * Whether the user may be sent back there after they agreed. It has to be our app, or a stranger's page would
 * get to know what was agreed to.
 */
export function isOurApp(url: string): boolean {
  if (!URL.canParse(url)) return false;
  const { protocol, origin, hostname } = new URL(url);
  if (protocol === "dolphin:") return true;
  if (webAppUrl() && origin === new URL(webAppUrl()).origin) return true;
  if (!isDevelopment()) return false;
  return protocol === "exp:" || (/^https?:$/.test(protocol) && isNearby(hostname));
}

/** This computer, or a phone on the same network. */
function isNearby(hostname: string): boolean {
  return /^(localhost|127\.0\.0\.1|10(\.\d+){3}|192\.168(\.\d+){2}|172\.(1[6-9]|2\d|3[01])(\.\d+){2})$/.test(hostname);
}

export function withQuery(url: string, values: Record<string, string>): string {
  const separator = url.includes("?") ? "&" : "?";
  return `${url}${separator}${new URLSearchParams(values)}`;
}

/** Opens the app by itself where the phone allows that. Some only do it for a tap. */
export function returnPage(app: string, website: string): string {
  // They were made by `withQuery`, so there is nothing in them that could end the attribute.
  const link = (url: string, words: string, style: string) => `<a href="${url.replaceAll("&", "&amp;")}" style="${style}">${words}</a>`;
  const button = "display:block;padding:14px 28px;border-radius:99px;background:#292925;color:#fff;text-decoration:none;font-weight:500";
  return [
    '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">',
    `<title>Back to Dolphin</title><meta http-equiv="refresh" content="0;url=${app.replaceAll("&", "&amp;")}"></head>`,
    '<body style="margin:0;min-height:100vh;display:flex;flex-direction:column;gap:20px;align-items:center;justify-content:center;background:#f8f7f4;color:#292925;font:16px system-ui">',
    link(app, "Back to Dolphin", button),
    website && link(website, "Go on in the browser", "color:#52514b"),
    "</body></html>",
  ].join("");
}
