/**
 * Tiny, dependency-free argument parser for the `/ocr*` commands.
 *
 * It never builds shell strings: tokens are parsed into typed flags and then
 * handed to the structured `ocr` argument builders.
 */

import { PROGRESS_DETAILS, type ProgressDetail } from "./progress.ts";

export type FlagType = "string" | "number" | "boolean";

export interface FlagDef {
  key: string;
  type: FlagType;
  values?: readonly string[];
}

export type FlagTable = Record<string, FlagDef>;

export interface ParsedFlags {
  flags: Record<string, string | number | boolean>;
  positionals: string[];
  errors: string[];
}

/** Split on whitespace while honouring single and double quotes. */
export function tokenize(input: string, errors: string[] = []): string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: '"' | "'" | undefined;
  let started = false;
  for (const char of input) {
    if (quote !== undefined) {
      if (char === quote) quote = undefined;
      else current += char;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      started = true;
      continue;
    }
    if (/\s/.test(char)) {
      if (started) {
        tokens.push(current);
        current = "";
        started = false;
      }
      continue;
    }
    current += char;
    started = true;
  }
  if (quote !== undefined) errors.push(`Unterminated ${quote} quote in: ${input}`);
  if (started) tokens.push(current);
  return tokens;
}

/** Integer syntax accepted for numeric flags: `-12`, `0`, `42`. */
const INTEGER = /^-?\d+$/u;

export function parseFlags(tokens: readonly string[], table: FlagTable): ParsedFlags {
  const flags: Record<string, string | number | boolean> = {};
  const positionals: string[] = [];
  const errors: string[] = [];

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token === undefined) continue;
    if (token === "--") {
      // Everything after `--` is a positional, so a value may start with `-`.
      positionals.push(...tokens.slice(i + 1));
      break;
    }
    if (!token.startsWith("-") || token === "-") {
      positionals.push(token);
      continue;
    }
    const eq = token.indexOf("=");
    const name = eq >= 0 ? token.slice(0, eq) : token;
    const inline = eq >= 0 ? token.slice(eq + 1) : undefined;
    const def = table[name];
    if (def === undefined) {
      errors.push(`Unknown flag ${name}`);
      continue;
    }
    if (def.type === "boolean") {
      if (inline !== undefined) {
        if (inline === "true" || inline === "false") flags[def.key] = inline === "true";
        else errors.push(`Flag ${name} is boolean; got "${inline}"`);
      } else {
        flags[def.key] = true;
      }
      continue;
    }
    // Peek first: a rejected value must not swallow the flag that follows it,
    // and a negative number is a value rather than a new flag.
    const value = inline ?? tokens[i + 1];
    if (
      value === undefined ||
      value === "" ||
      (inline === undefined && value.startsWith("-") && !INTEGER.test(value))
    ) {
      errors.push(`Flag ${name} needs a value`);
      continue;
    }
    if (inline === undefined) i++;
    if (def.type === "number") {
      if (!INTEGER.test(value)) {
        errors.push(`Flag ${name} needs an integer; got "${value}"`);
        continue;
      }
      flags[def.key] = Number(value);
      continue;
    }
    if (def.values !== undefined && !def.values.includes(value)) {
      errors.push(`Flag ${name} must be one of ${def.values.join(", ")}; got "${value}"`);
      continue;
    }
    flags[def.key] = value;
  }
  return { flags, positionals, errors };
}

export function stringFlag(flags: ParsedFlags["flags"], key: string): string | undefined {
  const value = flags[key];
  return typeof value === "string" ? value : undefined;
}

export function numberFlag(flags: ParsedFlags["flags"], key: string): number | undefined {
  const value = flags[key];
  return typeof value === "number" ? value : undefined;
}

export function boolFlag(flags: ParsedFlags["flags"], key: string): boolean {
  return flags[key] === true;
}

/** `--progress` selector, validated against the supported detail levels. */
export function detailFlag(
  flags: ParsedFlags["flags"],
  key = "progress",
): ProgressDetail | undefined {
  const value = stringFlag(flags, key);
  return value === undefined ? undefined : PROGRESS_DETAILS.find((detail) => detail === value);
}

const interactiveFlags: FlagTable = {
  "--interactive": { key: "interactive", type: "boolean" },
  "--no-interactive": { key: "noInteractive", type: "boolean" },
};

const scopeFlags: FlagTable = {
  "--from": { key: "from", type: "string" },
  "--to": { key: "to", type: "string" },
  "-c": { key: "commit", type: "string" },
  "--commit": { key: "commit", type: "string" },
  "-b": { key: "background", type: "string" },
  "--background": { key: "background", type: "string" },
  "-B": { key: "backgroundFile", type: "string" },
  "--background-file": { key: "backgroundFile", type: "string" },
  "--repo": { key: "repo", type: "string" },
  "--concurrency": { key: "concurrency", type: "number" },
  "--timeout": { key: "timeout", type: "number" },
  "--effort": { key: "effort", type: "string", values: ["low", "medium", "high"] },
  "--model": { key: "model", type: "string" },
  "--provider": { key: "provider", type: "string" },
  "--exclude": { key: "exclude", type: "string" },
  "--resume": { key: "resume", type: "string" },
  "--rule": { key: "rule", type: "string" },
  "--max-git-procs": { key: "maxGitProcs", type: "number" },
  "--output": { key: "output", type: "string" },
  "-o": { key: "output", type: "string" },
  "--confidence": {
    key: "confidence",
    type: "string",
    values: ["high", "all"],
  },
  "--all": { key: "confidenceAll", type: "boolean" },
  ...interactiveFlags,
};

/** How much of ocr's live stderr progress stream to surface; shared by the long commands. */
const progressFlags: FlagTable = {
  "--progress": { key: "progress", type: "string", values: [...PROGRESS_DETAILS] },
};

export const REVIEW_FLAGS: FlagTable = {
  ...scopeFlags,
  ...progressFlags,
  "-p": { key: "preview", type: "boolean" },
  "--preview": { key: "preview", type: "boolean" },
  "--analysis": { key: "analysis", type: "boolean" },
  "--max-tokens": { key: "maxTokens", type: "number" },
  "--max-tokens-budget": { key: "maxTokensBudget", type: "number" },
  "--max-tools": { key: "maxTools", type: "number" },
  "--no-filter": { key: "noFilter", type: "boolean" },
  "--sarif": { key: "sarif", type: "string" },
  "--save-md": { key: "saveMd", type: "string" },
};

export const SCAN_FLAGS: FlagTable = {
  ...scopeFlags,
  ...progressFlags,
  "--path": { key: "path", type: "string" },
  "--batch": { key: "batch", type: "string", values: ["none", "by-language", "by-directory"] },
  "--max-tokens": { key: "maxTokens", type: "number" },
  "--max-tokens-budget": { key: "maxTokensBudget", type: "number" },
  "--max-tools": { key: "maxTools", type: "number" },
  "--no-plan": { key: "noPlan", type: "boolean" },
  "--no-dedup": { key: "noDedup", type: "boolean" },
  "--no-summary": { key: "noSummary", type: "boolean" },
  "--sarif": { key: "sarif", type: "string" },
  "--save-md": { key: "saveMd", type: "string" },
  "-p": { key: "preview", type: "boolean" },
  "--preview": { key: "preview", type: "boolean" },
};

export const FIX_FLAGS: FlagTable = {
  ...REVIEW_FLAGS,
  "--dry-run": { key: "dryRun", type: "boolean" },
  "--path": { key: "path", type: "string" },
  "--scan": { key: "scan", type: "boolean" },
  "--include-low-confidence": { key: "includeLowConfidence", type: "boolean" },
};

/** `--dry-run` is single-shot by design, so the loop does not inherit it. */
const { ["--dry-run"]: _loopDryRun, ...LOOP_INHERITED_FLAGS } = FIX_FLAGS;

export const LOOP_FLAGS: FlagTable = {
  ...LOOP_INHERITED_FLAGS,
  "--max-rounds": { key: "maxRounds", type: "number" },
  "--no-stop-on-clean": { key: "noStopOnClean", type: "boolean" },
  "--mode": { key: "mode", type: "string", values: ["review", "scan"] },
};

export const CONFIG_FLAGS: FlagTable = {
  "--key": { key: "key", type: "string" },
  "--value": { key: "value", type: "string" },
  "--action": { key: "action", type: "string", values: ["show", "set", "unset", "test"] },
  "--reveal": { key: "reveal", type: "boolean" },
  ...interactiveFlags,
};

export const RULES_FLAGS: FlagTable = {
  "--action": { key: "action", type: "string", values: ["check", "scaffold"] },
  "--path": { key: "path", type: "string" },
  "--repo": { key: "repo", type: "string" },
  "--rule": { key: "rule", type: "string" },
  "--scope": { key: "scope", type: "string", values: ["project", "global"] },
  "--overwrite": { key: "overwrite", type: "boolean" },
};

export const VIEWER_FLAGS: FlagTable = {
  "--stop": { key: "stop", type: "boolean" },
  "--addr": { key: "addr", type: "string" },
  "--open": { key: "open", type: "string", values: ["auto", "always", "never"] },
};

export const PR_FLAGS: FlagTable = {
  ...scopeFlags,
  "--post": { key: "post", type: "boolean" },
};

export const DELEGATE_FLAGS: FlagTable = {
  ...scopeFlags,
};

/** Free-text routing hints for `/ocr <natural language>`. */
export function inferSubcommand(input: string): string {
  if (/\b(scan|whole repo|entire repo|full repo|all files)\b/i.test(input)) return "scan";
  if (/\b(viewer|web ?ui|session transcript|browse sessions)\b/i.test(input)) return "viewer";
  if (/\b(loop|repeat(ed)?ly|until clean|re-?review)\b/i.test(input)) return "loop";
  if (/\b(config|configuration|api key|endpoint|model settings?)\b/iu.test(input)) return "config";
  if (/\b(rules|rule\.json|guidelines)\b/iu.test(input)) return "rules";
  if (/\b(fix|apply|patch)\b/i.test(input)) return "fix";
  if (/\b(pull request|merge request|github\.com|gitlab\.com|pr|mr)\b/iu.test(input)) return "pr";
  if (/\bdelegat/i.test(input)) return "delegate";
  return "review";
}
