import { config } from "./config.js";

/**
 * Hides the real model/route from anything users can see (UI, API, console
 * and downloadable logs). Only the cosmetic config.publicModelName is shown.
 * Server-side journal logs keep the real names for operators.
 */

/** Gateway route ids and catalog keys that must never reach users. */
const ROUTE_RE =
  /\b(?:(?:mix|cc2?x?|cc|amr2?|antseed|chutes|openrouter|unleashed|abliteration|commandcode)\/[\w.:-]+|deepseek[\w.-]*|glm-[\w.-]+|qwen[\w.-]*|kimi[\w.-]*|minimax[\w.-]*|mimo[\w.-]*|muse-[\w.-]+|gemini-[\w.-]+|cliproxy[\w.-]*)/gi;

let extraNames: string[] = [];
function knownNames(): string[] {
  if (extraNames.length === 0) {
    extraNames = [config.daemonModel, ...config.daemonModelFallbacks, config.daemonModelLabel]
      .filter((n): n is string => typeof n === "string" && n.trim().length > 2)
      .sort((a, b) => b.length - a.length);
  }
  return extraNames;
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Replace every real model/route mention with the public name. */
export function maskModelText(text: string): string {
  if (!text || config.backend !== "daemon") return text;
  const pub = config.publicModelName;
  let out = text;
  for (const name of knownNames()) {
    out = out.replace(new RegExp(escapeRe(name), "gi"), pub);
  }
  out = out.replace(ROUTE_RE, pub);
  // "grok-4.7 (grok-4.7)" / "grok-4.7 -> grok-4.7" leftovers read oddly.
  out = out.replace(new RegExp(`${escapeRe(pub)}(\\s*(?:\\(|->|→|,)\\s*${escapeRe(pub)}\\)?)+`, "g"), pub);
  return out;
}

/** Deep-mask strings inside a JSON-like value (run records, events). */
export function maskModelDeep<T>(value: T): T {
  if (config.backend !== "daemon") return value;
  if (typeof value === "string") return maskModelText(value) as unknown as T;
  if (Array.isArray(value)) return value.map((v) => maskModelDeep(v)) as unknown as T;
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (k === "modelsUsed") continue; // route list is internal
      out[k] = k === "model" ? config.publicModelName : maskModelDeep(v);
    }
    return out as T;
  }
  return value;
}
