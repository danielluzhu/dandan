// Shared Claude helper for every site in /workspace.
//
// The key lives in /workspace/.env as ANTHROPIC_API_KEY. The sub-sites run with their own
// folder as the working directory, so Bun never loads the root .env for them; this file reads
// it directly. Without a key, aiEnabled() is false and every AI feature should hide itself.
//
//   import { aiEnabled, ask } from "../lib/claude.js";
//   const text = await ask({ system: "...", prompt: "..." });
//   const obj  = await ask({ prompt: "...", schema: { type: "object", ... } });  // parsed JSON

import Anthropic from "@anthropic-ai/sdk";
import { readFileSync } from "node:fs";

export const MODEL = "claude-opus-5-5";
const ROOT_ENV = new URL("../.env", import.meta.url).pathname;

function readKey() {
  if (process.env.ANTHROPIC_API_KEY) return process.env.ANTHROPIC_API_KEY.trim();
  try {
    const line = readFileSync(ROOT_ENV, "utf8")
      .split("\n")
      .find((l) => /^\s*ANTHROPIC_API_KEY\s*=/.test(l));
    if (!line) return "";
    return line.split("=").slice(1).join("=").trim().replace(/^["']|["']$/g, "");
  } catch {
    return "";
  }
}

let client = null;
let clientKey = "";
function getClient() {
  const key = readKey(); // re-read so adding the key to .env works without a restart
  if (!key) return null;
  if (!client || key !== clientKey) {
    client = new Anthropic({ apiKey: key, maxRetries: 2, timeout: 120_000 });
    clientKey = key;
  }
  return client;
}

export function aiEnabled() {
  return Boolean(readKey());
}

export class AIError extends Error {
  constructor(message, status = 502) {
    super(message);
    this.status = status;
  }
}

// Small in-process limiter so one page can't fire off dozens of parallel calls.
let inFlight = 0;
const MAX_IN_FLIGHT = 4;

/**
 * One Claude call. Returns the text, or the parsed object when `schema` is given.
 * @param {object} o
 * @param {string} [o.system]
 * @param {string} [o.prompt]            shorthand for a single user message
 * @param {Array}  [o.messages]          full message list instead of prompt
 * @param {object} [o.schema]            JSON schema → structured output, returns parsed JSON
 * @param {"low"|"medium"|"high"} [o.effort]  defaults to "low": these are quick page helpers
 * @param {number} [o.maxTokens]
 */
export async function ask({ system, prompt, messages, schema, effort = "low", maxTokens = 8000 }) {
  const c = getClient();
  if (!c) throw new AIError("AI is off: add ANTHROPIC_API_KEY to /workspace/.env", 503);
  if (inFlight >= MAX_IN_FLIGHT) throw new AIError("AI is busy, try again in a moment", 429);
  inFlight++;
  try {
    const output_config = { effort };
    if (schema) output_config.format = { type: "json_schema", schema };
    const res = await c.beta.messages.create({
      model: MODEL,
      max_tokens: maxTokens,
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      ...(system ? { system } : {}),
      messages: messages ?? [{ role: "user", content: prompt }],
      output_config,
    });
    if (res.stop_reason === "refusal") throw new AIError("Claude declined that request", 422);
    if (res.stop_reason === "max_tokens") throw new AIError("Claude's answer was cut off", 502);
    const text = res.content
      .filter((b) => b.type === "text")
      .map((b) => b.text)
      .join("")
      .trim();
    return schema ? JSON.parse(text) : text;
  } catch (err) {
    if (err instanceof AIError) throw err;
    if (err instanceof Anthropic.AuthenticationError) throw new AIError("The Anthropic API key was rejected", 503);
    if (err instanceof Anthropic.RateLimitError) throw new AIError("Rate limited by Anthropic, try again shortly", 429);
    if (err instanceof Anthropic.APIError) throw new AIError(`Claude API error ${err.status ?? ""}`.trim(), 502);
    if (err instanceof SyntaxError) throw new AIError("Claude returned malformed JSON", 502);
    throw new AIError(`AI request failed: ${err.message}`, 502);
  } finally {
    inFlight--;
  }
}

/** Turn an AIError (or anything) into a JSON Response. */
export function aiErrorResponse(err) {
  const status = err instanceof AIError ? err.status : 500;
  return Response.json({ error: err.message || "AI request failed" }, { status });
}
