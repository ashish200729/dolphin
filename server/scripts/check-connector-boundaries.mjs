import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";

/**
 * Architectural boundary guard (Spec Sections 2 & 12):
 *  - Only ComposioGateway and ComposioWebhookVerifier may import `@composio/*`.
 *  - No Dolphin code may call Composio's proxy or Google Gmail REST APIs directly.
 */
const ROOT = new URL("../src", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");
const ALLOWED_COMPOSIO_IMPORTERS = new Set([
  ["connectors", "gateway", "composio", "composio.gateway.ts"].join(sep),
  ["connectors", "gateway", "composio", "composio-webhook.verifier.ts"].join(sep),
]);

function walk(dir) {
  const out = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...walk(full));
    else if (full.endsWith(".ts")) out.push(full);
  }
  return out;
}

const violations = [];
for (const file of walk(ROOT)) {
  const rel = relative(ROOT, file);
  const content = readFileSync(file, "utf8");

  if (/from\s+["']@composio\//.test(content) && !ALLOWED_COMPOSIO_IMPORTERS.has(rel)) {
    violations.push(`${rel}: forbidden @composio/* import (only gateway and webhook verifier allowed)`);
  }
  if (/gmail\.googleapis\.com/.test(content)) {
    violations.push(`${rel}: forbidden direct call to Google Gmail API`);
  }
  if (/proxyExecute\s*\(/.test(content)) {
    violations.push(`${rel}: forbidden use of Composio Proxy Execute`);
  }
}

if (violations.length > 0) {
  console.error("Connector architecture boundary violations:\n" + violations.map((v) => ` - ${v}`).join("\n"));
  process.exit(1);
}

console.log("Connector architecture boundaries OK.");
