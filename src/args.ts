/**
 * Tiny, dependency-free argument parser for the `/ocr*` commands.
 *
 * It never builds shell strings: tokens are parsed into typed flags and then
 * handed to the structured `ocr` argument builders.
 */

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
export function tokenize(input: string): string[] {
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
  if (started) tokens.push(current);
  return tokens;
}

export function parseFlags(tokens: readonly string[], table: FlagTable): ParsedFlags {
  const flags: Record<string, string | number | boolean> = {};
  const positionals: string[] = [];
  const errors: string[] = [];

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token === undefined) continue;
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
    const value = inline ?? tokens[++i];
    if (value === undefined || (inline === undefined && value.startsWith("-"))) {
      errors.push(`Flag ${name} needs a value`);
      continue;
    }
    if (def.type === "number") {
      const num = Number(value);
      if (!Number.isInteger(num)) {
        errors.push(`Flag ${name} needs an integer; got "${value}"`);
        continue;
      }
      flags[def.key] = num;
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
  "--interactive": { key: "interactive", type: "boolean" },
  "--no-interactive": { key: "noInteractive", type: "boolean" },
};

export const REVIEW_FLAGS: FlagTable = {
  ...scopeFlags,
  "-p": { key: "preview", type: "boolean" },
  "--preview": { key: "preview", type: "boolean" },
  "--analysis": { key: "analysis", type: "boolean" },
  "--max-tokens": { key: "maxTokens", type: "number" },
  "--max-tokens-budget": { key: "maxTokensBudget", type: "number" },
  "--max-tools": { key: "maxTools", type: "number" },
  "--no-filter": { key: "noFilter", type: "boolean" },
};

export const SCAN_FLAGS: FlagTable = {
  ...scopeFlags,
  "--path": { key: "path", type: "string" },
  "--batch": { key: "batch", type: "string", values: ["none", "by-language", "by-directory"] },
  "--max-tokens": { key: "maxTokens", type: "number" },
  "--max-tokens-budget": { key: "maxTokensBudget", type: "number" },
  "--max-tools": { key: "maxTools", type: "number" },
  "--no-plan": { key: "noPlan", type: "boolean" },
  "--no-dedup": { key: "noDedup", type: "boolean" },
  "--no-summary": { key: "noSummary", type: "boolean" },
  "-p": { key: "preview", type: "boolean" },
  "--preview": { key: "preview", type: "boolean" },
};

export const FIX_FLAGS: FlagTable = {
  ...REVIEW_FLAGS,
  "--dry-run": { key: "dryRun", type: "boolean" },
  "--path": { key: "path", type: "string" },
  "--scan": { key: "scan", type: "boolean" },
};

export const LOOP_FLAGS: FlagTable = {
  ...FIX_FLAGS,
  "--max-rounds": { key: "maxRounds", type: "number" },
  "--no-stop-on-clean": { key: "stopOnClean", type: "boolean" },
  "--mode": { key: "mode", type: "string", values: ["review", "scan"] },
};

export const CONFIG_FLAGS: FlagTable = {
  "--key": { key: "key", type: "string" },
  "--value": { key: "value", type: "string" },
  "--action": { key: "action", type: "string", values: ["show", "set", "unset", "test"] },
  "--reveal": { key: "reveal", type: "boolean" },
  "--interactive": { key: "interactive", type: "boolean" },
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
  "--addr": { key: "addr", type: "string" },
  "--open": { key: "open", type: "string", values: ["auto", "always", "never"] },
};

export const PR_FLAGS: FlagTable = {
  "--post": { key: "post", type: "boolean" },
  "--confidence": { key: "confidence", type: "string", values: ["high", "all"] },
  "--all": { key: "confidenceAll", type: "boolean" },
  "--effort": { key: "effort", type: "string", values: ["low", "medium", "high"] },
  "--background": { key: "background", type: "string" },
  "-b": { key: "background", type: "string" },
  "--repo": { key: "repo", type: "string" },
  "--interactive": { key: "interactive", type: "boolean" },
};

export const DELEGATE_FLAGS: FlagTable = {
  ...scopeFlags,
};

/** Free-text routing hints for `/ocr <natural language>`. */
export function inferSubcommand(input: string): string {
  if (/\b(scan|whole repo|entire repo|full repo|all files)\b/i.test(input)) return "scan";
  if (/\b(viewer|web ?ui|session transcript|browse sessions)\b/i.test(input)) return "viewer";
  if (/\b(loop|repeat(ed)?ly|until clean|re-?review)\b/i.test(input)) return "loop";
  if (/\b(config|provider|api key|endpoint|model)\b/i.test(input)) return "config";
  if (/\b(rules?|rule\.json|guidelines)\b/i.test(input)) return "rules";
  if (/\b(fix|apply|patch)\b/i.test(input)) return "fix";
  if (/\b(pull request|merge request|github\.com|gitlab\.com|\bpr\s*#?\d+|\bmr\s*!?\d+)/i.test(input)) return "pr";
  if (/\bdelegat/i.test(input)) return "delegate";
  return "review";
}
