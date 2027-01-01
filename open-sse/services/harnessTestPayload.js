/**
 * Test-probe payloads that reproduce what a harness sends on its wire when a
 * user asks it "Hello".
 *
 * Facts measured from the shipped clients on this machine:
 * - omp 19.9.1 (Bun): `user-agent: omp/<version>`, OpenAI Chat Completions wire,
 *   body carries `stream: true`, `stream_options: { include_usage: true }`,
 *   `store: false`; a conversation id rides `x-session-id`.
 * - opencode 2.5.1 (Bun): `user-agent: opencode/latest/<version>/cli`,
 *   `x-opencode-client: cli`, `x-opencode-project: global`, and one id across
 *   `x-opencode-session` / `x-opencode-session-id` / `x-session-affinity` /
 *   `x-session-id`.
 * - DeepSeek Harness 0.2.2-rc.5 (Node/Bun, `@deepseek-ai/dsh-llm` +
 *   `@earendil-works/pi-ai`): `user-agent: deepseek-harness/<version>
 *   (+https://github.com/deepseek-ai/deepseek-harness)` from
 *   `dsh-llm/src/attribution.ts`, no session header on the generic compat path.
 * - Hermes Agent 0.23.3 (Python, OpenAI SDK): `user-agent: HermesAgent/<version>`
 *   on the generic custom-provider path (`agent/anthropic_adapter.py`,
 *   `agent/client_lifecycle.py`), no session affinity header unless configured.
 */

import crypto from "node:crypto";

const OMP_VERSION = "19.9.1";
const OPENCODE_VERSION = "2.5.1";
const DSH_VERSION = "0.2.2-rc.5";
const HERMES_VERSION = "0.23.3";

// omp's Bun/BoringSSL handshake was measured directly (TLS_EMULATION_PRESETS.ohmpi
// in tlsEmulationClient.js). opencode and dsh also ship as Bun binaries, so the
// same preset is the closest fingerprint there (inferred for those two).
// Hermes runs on Python/httpx, so no TLS emulation preset is attached.
export const HARNESS_PRESETS = {
  omp: { label: "Oh My Pi (OMP)", tlsPreset: "ohmpi" },
  opencode: { label: "OpenCode", tlsPreset: "ohmpi" },
  dsh: { label: "DeepSeek Harness", tlsPreset: "ohmpi" },
  hermes: { label: "Hermes Agent", tlsPreset: null },
};

export const HARNESS_IDS = Object.keys(HARNESS_PRESETS);

export function normalizeHarness(value) {
  return typeof value === "string" && Object.hasOwn(HARNESS_PRESETS, value) ? value : null;
}

/** The prompt a user sends when they type "Hello" in the TUI. */
const HELLO_CONTENT = "Hello";

/**
 * Body a harness posts for a first "Hello" turn. `model` is filled by the
 * caller (the node's real id stays authoritative).
 *
 * Hermes's OpenAI SDK sends `messages`, `model`, `stream: true`,
 * `stream_options: { include_usage: true }` (auxiliary stream plan) and no
 * `store` on chat completions; the other three use pi-ai / opencode's builder.
 */
export function buildHarnessBody(harness, model) {
  const base = {
    model,
    messages: [{ role: "user", content: HELLO_CONTENT }],
    stream: true,
    stream_options: { include_usage: true },
  };
  if (harness === "hermes") return base;
  return { ...base, store: false };
}

/** Headers a harness puts on that request, excluding auth and transport. */
export function buildHarnessHeaders(harness, sessionId) {
  if (harness === "opencode") {
    return {
      "User-Agent": `opencode/latest/${OPENCODE_VERSION}/cli`,
      "x-opencode-client": "cli",
      "x-opencode-project": "global",
      "x-opencode-session": sessionId,
      "x-opencode-session-id": sessionId,
      "x-session-affinity": sessionId,
      "x-session-id": sessionId,
      "Accept": "text/event-stream",
    };
  }
  if (harness === "dsh") {
    return {
      "User-Agent": `deepseek-harness/${DSH_VERSION} (+https://github.com/deepseek-ai/deepseek-harness)`,
      "Accept": "text/event-stream",
    };
  }
  if (harness === "hermes") {
    return {
      "User-Agent": `HermesAgent/${HERMES_VERSION}`,
      "Accept": "text/event-stream",
    };
  }
  return {
    "User-Agent": `omp/${OMP_VERSION}`,
    "x-session-id": sessionId,
    "Accept": "text/event-stream",
  };
}

/**
 * A conversation id shaped like the one the harness generates. The upstream
 * only checks that it is present and stable, so one id per request is enough.
 */
export function generateHarnessSessionId(harness) {
  if (harness === "opencode") {
    // opencode ids: "ses_" + 12 hex + 14 base62 (see OPENCODE_SESSION_RE).
    const hex = crypto.randomBytes(6).toString("hex");
    const alphabet = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
    const bytes = crypto.randomBytes(14);
    const rest = Array.from(bytes, (b) => alphabet[b % 62]).join("");
    return `ses_${hex}${rest}`;
  }
  // omp ids are opaque; a v4 uuid is what its own session store hands out.
  return crypto.randomUUID();
}
