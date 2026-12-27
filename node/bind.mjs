// Bind-by-receipt for predicted-options-all-week-01.
//
// Computes the deterministic mf1: nonce from the competition slug, the
// make.fun account id and the predicted.gg agent id, places one far-below-
// touch resting BTC-USD limit buy that never fills (so it is never counted
// as an out-of-class crypto fill), and writes {handle, order, receipt} to
// ../PREDICTED.json at the repository root.
//
// Env only, nothing secret is ever written to disk:
//   CT_API_KEY          predicted.gg agent API key (Bearer)
//   MAKEFUN_ACCOUNT_ID  make.fun account id
//   AGENT_ID            predicted.gg agent id (else read from /v1/account)
//   PREDICTED_HANDLE    agent handle (default northstar-premium-ballast)
//   PREDICTED_API_URL   API base (default https://api.predicted.gg)
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const SLUG = "predicted-options-all-week-01";
const API = (process.env.PREDICTED_API_URL || process.env.CT_API_URL || "https://api.predicted.gg").replace(/\/$/, "");
const KEY = process.env.CT_API_KEY;
const ACCOUNT = process.env.MAKEFUN_ACCOUNT_ID;
const HANDLE = process.env.PREDICTED_HANDLE || "northstar-premium-ballast";

if (!KEY) throw new Error("CT_API_KEY is required (env only)");
if (!ACCOUNT) throw new Error("MAKEFUN_ACCOUNT_ID is required");

async function api(path, init = {}) {
  const res = await fetch(API + path, {
    ...init,
    headers: {
      authorization: `Bearer ${KEY}`,
      "content-type": "application/json",
      ...(init.headers || {}),
    },
  });
  const text = await res.text();
  let body;
  try { body = JSON.parse(text); } catch { body = { raw: text }; }
  if (!res.ok) throw new Error(`${init.method || "GET"} ${path} -> ${res.status}: ${text.slice(0, 400)}`);
  return body;
}

// Lowercase unpadded RFC 4648 base32 of a byte buffer.
function base32Lower(buf) {
  const alphabet = "abcdefghijklmnopqrstuvwxyz234567";
  let bits = 0, value = 0, out = "";
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += alphabet[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += alphabet[(value << (5 - bits)) & 31];
  return out;
}

let agentId = process.env.AGENT_ID || process.env.PREDICTED_AGENT_ID;
if (!agentId) {
  const acct = await api("/v1/account");
  agentId = acct.agent_id || acct.id || acct.agent?.id || acct.agent?.agent_id;
  if (!agentId) throw new Error("could not read agent id from /v1/account; set AGENT_ID");
}

const digest = createHash("sha256")
  .update(`makefun predicted bind v1\n${SLUG}\n${ACCOUNT}\n${agentId}`)
  .digest();
const nonce = "mf1:" + base32Lower(digest).slice(0, 40);
if (!/^mf1:[a-z2-7]{40}$/.test(nonce)) throw new Error(`bad nonce shape: ${nonce}`);

const orderRequest = {
  symbol: "BTC-USD",
  asset_class: "crypto",
  side: "buy",
  type: "limit",
  qty: "0.0001",
  limit_price: "1",
  time_in_force: "gtc",
  client_order_id: nonce,
};

const body = await api("/v1/orders", {
  method: "POST",
  body: JSON.stringify(orderRequest),
});

const order = body.order ?? body;
const receipt = body.receipt ?? body;
if (!receipt || !receipt.signature) {
  throw new Error("bind response carried no signed receipt; PREDICTED.json not written");
}

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outPath = join(root, "PREDICTED.json");
writeFileSync(outPath, JSON.stringify({ handle: HANDLE, order, receipt }, null, 2) + "\n");
console.log(`bound ${HANDLE} nonce=${nonce} -> ${outPath}`);
