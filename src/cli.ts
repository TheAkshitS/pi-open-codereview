/**
 * Safe CLI layer for the `ocr` binary (Open Code Review).
 *
 * Every invocation is a structured argument array; user strings are validated
 * before they can reach `ocr` (no shell is ever involved). JSON results are
 * written to a file so large reviews cannot be truncated by stdout limits.
 */

import type { Stats } from "node:fs";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProgressDetail } from "./progress.ts";
import type {
  Effort,
  ExecHost,
  Finding,
  JsonValue,
  OcrWarning,
  ParsedPreview,
  PreviewFile,
  ParsedReview,
  ReviewSummary,
  RunResult,
  Severity,
} from "./types.ts";
import { OcrError } from "./types.ts";

export const DEFAULT_BIN = "ocr";
export const INSTALL_PACKAGE = "@alibaba-group/open-code-review";

/** Longest run we let `pi.exec` keep a review process alive (30 min). */
export const DEFAULT_LLM_TIMEOUT_MS = 30 * 60_000;
/** Deterministic `ocr` calls are fast; cap them so a hang cannot stall pi. */
export const DEFAULT_QUICK_TIMEOUT_MS = 60_000;
export const MAX_OUTPUT_BYTES = 32 * 1024 * 1024;

export function ocrBin(): string {
  const fromEnv = process.env.OCR_BIN?.trim();
  return fromEnv && fromEnv.length > 0 ? fromEnv : DEFAULT_BIN;
}

/* -------------------------------------------------------------------------- */
/* Input validation                                                           */
/* -------------------------------------------------------------------------- */

const REF_RE = /^[A-Za-z0-9][A-Za-z0-9._/@^~-]*$/;

export function assertRef(label: string, value: string): string {
  if (!REF_RE.test(value)) {
    throw new OcrError(
      "input",
      `Invalid ${label} "${value}". Use a git ref such as main, origin/main, v1.2.0 or HEAD~1.`,
    );
  }
  return value;
}

export function assertSafePath(label: string, value: string): string {
  // Control characters are rejected on purpose: this is the CLI-argument injection guard.
  // oxlint-disable-next-line no-control-regex
  if (value.length === 0 || /[\u0000-\u001f]/.test(value) || value.startsWith("-")) {
    throw new OcrError("input", `Invalid ${label} "${value}".`);
  }
  return value;
}

export function assertPathList(label: string, value: string): string {
  const parts = value.split(",").map((p) => p.trim());
  if (parts.some((p) => p.length === 0)) {
    throw new OcrError("input", `Invalid ${label} "${value}": empty path in list.`);
  }
  for (const part of parts) assertSafePath(label, part);
  return value;
}

function assertInteger(label: string, value: number, min: number, max: number): number {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new OcrError(
      "input",
      `Invalid ${label} ${String(value)}: expected integer ${min}..${max}.`,
    );
  }
  return value;
}

function assertEnum<T extends string>(label: string, value: string, allowed: readonly T[]): T {
  if (!(allowed as readonly string[]).includes(value)) {
    throw new OcrError(
      "input",
      `Invalid ${label} "${value}": expected one of ${allowed.join(", ")}.`,
    );
  }
  return value as T;
}

function pushString(args: string[], flag: string, value: string | undefined, label = flag): void {
  if (value === undefined || value === "") return;
  args.push(flag, assertSafePath(label, value));
}

function pushRef(args: string[], flag: string, value: string | undefined): void {
  if (value === undefined || value === "") return;
  args.push(flag, assertRef(flag, value));
}

function pushEnum(
  args: string[],
  flag: string,
  value: string | undefined,
  allowed: readonly string[],
): void {
  if (value === undefined || value === "") return;
  args.push(flag, assertEnum(flag, value, allowed));
}

function pushInt(
  args: string[],
  flag: string,
  value: number | undefined,
  min: number,
  max: number,
): void {
  if (value === undefined) return;
  args.push(flag, String(assertInteger(flag, value, min, max)));
}

export const EFFORTS: readonly Effort[] = ["low", "medium", "high"];
export type BatchStrategy = "none" | "by-language" | "by-directory";
export const BATCH_STRATEGIES: readonly BatchStrategy[] = ["none", "by-language", "by-directory"];
export const VIEWER_OPEN = ["auto", "always", "never"] as const;

/* -------------------------------------------------------------------------- */
/* Parameter shapes (kept in sync with the tool schemas in index.ts)          */
/* -------------------------------------------------------------------------- */

export interface ReviewParams {
  from?: string;
  to?: string;
  commit?: string;
  background?: string;
  backgroundFile?: string;
  repo?: string;
  concurrency?: number;
  timeout?: number;
  effort?: Effort;
  model?: string;
  provider?: string;
  exclude?: string;
  resume?: string;
  rule?: string;
  analysis?: boolean;
  preview?: boolean;
  maxTokens?: number;
  maxTokensBudget?: number;
  maxTools?: number;
  maxGitProcs?: number;
  noFilter?: boolean;
  output?: string;
  /** How much of ocr's stderr progress stream to surface. */
  progress?: ProgressDetail;
  /** Write findings as SARIF 2.1.0 at this path. */
  sarif?: string;
  /** Write the severity-ranked Markdown report at this path. */
  saveMd?: string;
}

export interface ScanParams {
  path?: string;
  repo?: string;
  background?: string;
  backgroundFile?: string;
  concurrency?: number;
  timeout?: number;
  model?: string;
  provider?: string;
  exclude?: string;
  resume?: string;
  rule?: string;
  preview?: boolean;
  maxTokens?: number;
  maxTokensBudget?: number;
  maxTools?: number;
  maxGitProcs?: number;
  noPlan?: boolean;
  /** `ocr scan`'s BATCH_STRATEGY override. */
  batch?: BatchStrategy;
  noDedup?: boolean;
  noSummary?: boolean;
  output?: string;
  /** How much of ocr's stderr progress stream to surface. */
  progress?: ProgressDetail;
  /** Write findings as SARIF 2.1.0 at this path. */
  sarif?: string;
  /** Write the severity-ranked Markdown report at this path. */
  saveMd?: string;
}

/* -------------------------------------------------------------------------- */
/* Argument builders                                                          */
/* -------------------------------------------------------------------------- */

/**
 * Target and model options shared by `review` and `scan`, in one stable order.
 * Both modes must accept the same set; add a flag here, never to one builder.
 */
interface RunScopeFlags {
  background?: string;
  backgroundFile?: string;
  repo?: string;
  concurrency?: number;
  timeout?: number;
  effort?: Effort;
  model?: string;
  provider?: string;
  exclude?: string;
  resume?: string;
}

function pushRunScope(
  args: string[],
  params: RunScopeFlags,
  opts: { effort?: boolean } = {},
): void {
  pushString(args, "--background", params.background, "--background");
  pushString(args, "--background-file", params.backgroundFile, "--background-file");
  pushString(args, "--repo", params.repo, "--repo");
  pushInt(args, "--concurrency", params.concurrency, 1, 64);
  pushInt(args, "--timeout", params.timeout, 1, 1440);
  if (opts.effort !== false) pushEnum(args, "--effort", params.effort, EFFORTS);
  if (params.model !== undefined) args.push("--model", assertSafePath("--model", params.model));
  if (params.provider !== undefined) {
    args.push("--provider", assertSafePath("--provider", params.provider));
  }
  if (params.exclude !== undefined) {
    args.push("--exclude", assertSafePath("--exclude", params.exclude));
  }
  if (params.resume !== undefined) {
    args.push("--resume", assertRef("--resume", params.resume));
  }
}

/** Close a JSON run the same way every time: format, audience and output file. */
function pushJsonOutput(
  args: string[],
  outputFile: string | undefined,
  output: string | undefined,
  audience: OcrAudience,
): void {
  args.push("--format", "json", "--audience", audience);
  const out = outputFile ?? output;
  if (out !== undefined) args.push("--output", assertSafePath("--output", out));
}

/**
 * Build `ocr review ...` arguments.
 *
 * `outputFile` is the JSON destination chosen by the runner; when omitted the
 * caller's own `params.output` is used (if any).
 */
export function buildReviewArgs(
  params: ReviewParams,
  outputFile?: string,
  audience: OcrAudience = "agent",
): string[] {
  const args: string[] = ["review"];

  if (params.commit !== undefined) {
    if (params.from !== undefined || params.to !== undefined) {
      throw new OcrError("input", "--commit cannot be combined with --from/--to.");
    }
    args.push("--commit", assertRef("--commit", params.commit));
  }
  pushRef(args, "--from", params.from);
  pushRef(args, "--to", params.to);

  if (params.preview === true) args.push("--preview");
  pushRunScope(args, params);
  pushString(args, "--rule", params.rule, "--rule");
  if (params.analysis === true) args.push("--analysis");
  pushInt(args, "--max-tokens", params.maxTokens, 1, 10_000_000);
  pushInt(args, "--max-tokens-budget", params.maxTokensBudget, 1, 1_000_000_000);
  pushInt(args, "--max-tools", params.maxTools, 1, 1000);
  pushInt(args, "--max-git-procs", params.maxGitProcs, 1, 256);
  if (params.noFilter === true) args.push("--no-filter");

  pushJsonOutput(args, outputFile, params.output, audience);
  return args;
}

/** `ocr scan` has no `--effort` or ref flags in ocr 1.14.x (verified). */
export function buildScanArgs(
  params: ScanParams,
  outputFile?: string,
  audience: OcrAudience = "agent",
): string[] {
  const args: string[] = ["scan"];
  if (params.path !== undefined) args.push("--path", assertPathList("--path", params.path));
  if (params.preview === true) args.push("--preview");
  pushRunScope(args, params, { effort: false });
  pushString(args, "--rule", params.rule, "--rule");
  pushInt(args, "--max-tokens", params.maxTokens, 1, 10_000_000);
  pushInt(args, "--max-tokens-budget", params.maxTokensBudget, 1, 1_000_000_000);
  pushInt(args, "--max-tools", params.maxTools, 1, 1000);
  pushInt(args, "--max-git-procs", params.maxGitProcs, 1, 256);
  pushEnum(args, "--batch", params.batch, BATCH_STRATEGIES);
  if (params.noPlan === true) args.push("--no-plan");
  if (params.noDedup === true) args.push("--no-dedup");
  if (params.noSummary === true) args.push("--no-summary");

  pushJsonOutput(args, outputFile, params.output, audience);
  return args;
}

export interface DelegateParams {
  from?: string;
  to?: string;
  commit?: string;
  background?: string;
  backgroundFile?: string;
  repo?: string;
  exclude?: string;
  rule?: string;
  maxGitProcs?: number;
}

const delegateScope = (args: string[], params: DelegateParams): void => {
  if (params.commit !== undefined) {
    if (params.from !== undefined || params.to !== undefined) {
      throw new OcrError("input", "--commit cannot be combined with --from/--to.");
    }
    args.push("--commit", assertRef("--commit", params.commit));
  }
  pushRef(args, "--from", params.from);
  pushRef(args, "--to", params.to);
  pushString(args, "--background", params.background, "--background");
  pushString(args, "--background-file", params.backgroundFile, "--background-file");
  pushString(args, "--repo", params.repo, "--repo");
  if (params.exclude !== undefined)
    args.push("--exclude", assertSafePath("--exclude", params.exclude));
  pushString(args, "--rule", params.rule, "--rule");
  pushInt(args, "--max-git-procs", params.maxGitProcs, 1, 256);
};

/**
 * Deterministic, no-LLM file discovery for delegation mode. `delegate` has no
 * `--output`/`--audience` flags in ocr 1.14; the payload arrives on stdout.
 */
export function buildDelegatePreviewArgs(params: DelegateParams): string[] {
  const args: string[] = ["delegate", "preview"];
  delegateScope(args, params);
  args.push("--format", "json");
  return args;
}

/** Deterministic, no-LLM rule resolution for delegation mode (stdout JSON). */
export function buildDelegateRuleArgs(paths: readonly string[], params: DelegateParams): string[] {
  if (paths.length === 0) throw new OcrError("input", "delegate rule needs at least one path.");
  const args: string[] = ["delegate", "rule"];
  delegateScope(args, params);
  args.push("--format", "json", "--");
  for (const p of paths) args.push(assertSafePath("path", p));
  return args;
}

export function buildRulesCheckArgs(
  path: string,
  params: { repo?: string; rule?: string } = {},
): string[] {
  const args = ["rules", "check", assertSafePath("path", path)];
  pushString(args, "--repo", params.repo, "--repo");
  pushString(args, "--rule", params.rule, "--rule");
  return args;
}

export function buildConfigSetArgs(key: string, value: string): string[] {
  if (!/^[A-Za-z0-9_.-]+$/.test(key)) throw new OcrError("input", `Invalid config key "${key}".`);
  if (value.length === 0) throw new OcrError("input", "Config value must not be empty.");
  // oxlint-disable-next-line no-control-regex
  if (/[\u0000-\u001f]/.test(value) || value.startsWith("-")) {
    // Never echo the value: `config set` values are usually API keys.
    throw new OcrError(
      "input",
      'Invalid config value: it must not start with "-" or contain control characters.',
    );
  }
  return ["config", "set", key, value];
}

export function buildConfigUnsetArgs(key: string): string[] {
  if (!/^[A-Za-z0-9_.-]+$/.test(key)) throw new OcrError("input", `Invalid config key "${key}".`);
  return ["config", "unset", key];
}

export function buildLlmTestArgs(): string[] {
  return ["llm", "test"];
}

/** Read-only auth state. Safe for commands: `auth status` never prompts. */
export function buildAuthStatusArgs(): string[] {
  return ["auth", "status"];
}

/**
 * `auth login` may need a TTY/browser. This builder exists so commands can print
 * the exact terminal command; the extension never runs it.
 */
export function buildAuthLoginArgs(): string[] {
  return ["auth", "login"];
}

export function buildLlmProvidersArgs(): string[] {
  return ["llm", "providers"];
}

export function buildLlmModelsArgs(): string[] {
  return ["llm", "models"];
}

export function buildViewerArgs(opts: { addr?: string; open?: string } = {}): string[] {
  const args = ["viewer"];
  if (opts.addr !== undefined) args.push("--addr", assertSafePath("--addr", opts.addr));
  if (opts.open !== undefined) args.push("--open", assertEnum("--open", opts.open, VIEWER_OPEN));
  return args;
}

export function buildSessionListArgs(opts: { json?: boolean; repo?: string } = {}): string[] {
  const args = ["session", "list"];
  if (opts.json === true) args.push("--json");
  pushString(args, "--repo", opts.repo, "--repo");
  return args;
}

/* -------------------------------------------------------------------------- */
/* Process execution                                                          */
/* -------------------------------------------------------------------------- */

export interface RunOptions {
  cwd: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  /** When set, stderr is streamed line-by-line instead of buffered. */
  onStderrLine?: (line: string) => void;
  /** Output audience; never inferred from whether progress is streaming. */
  audience?: OcrAudience;
}

function isMissingBinary(error: unknown, bin: string): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /ENOENT|not found|no such file/i.test(message) && message.includes(bin);
}

/** Run `ocr` with structured args and normalise the result. */
export async function runOcr(
  host: ExecHost,
  args: readonly string[],
  opts: RunOptions,
): Promise<RunResult> {
  const bin = ocrBin();
  const argv = [...args];
  const started = Date.now();
  try {
    const common = {
      cwd: opts.cwd,
      signal: opts.signal,
      timeout: opts.timeoutMs ?? DEFAULT_LLM_TIMEOUT_MS,
      maxBuffer: MAX_OUTPUT_BYTES,
    };
    const stream = opts.onStderrLine;
    const streamFn = stream === undefined ? undefined : host.stream;
    const result =
      streamFn === undefined
        ? await host.exec(bin, argv, common)
        : await streamFn(bin, argv, { ...common, onStderrLine: stream });
    const durationMs = Date.now() - started;
    const stdout = result.stdout ?? "";
    const stderr = result.stderr ?? "";
    // `spawnCollect` always kills with SIGKILL (137); `pi.exec` uses SIGTERM (143).
    const killedCode = streamFn === undefined ? 143 : 137;
    const code = typeof result.code === "number" ? result.code : result.killed ? killedCode : 1;
    const sessionId = extractSessionId(stdout, stderr);
    return {
      ok: code === 0,
      code,
      stdout,
      stderr,
      args: argv,
      ...(sessionId !== undefined ? { sessionId } : {}),
      truncated: result.truncated === true,
      killed: result.killed === true,
      durationMs,
    };
  } catch (error) {
    if (isMissingBinary(error, bin)) {
      throw new OcrError(
        "missing-binary",
        `The \`${bin}\` binary was not found on PATH.`,
        `Install it with: npm i -g ${INSTALL_PACKAGE} (or set OCR_BIN to an existing binary).`,
      );
    }
    if (opts.signal?.aborted) {
      return {
        ok: false,
        code: 130,
        stdout: "",
        stderr: "cancelled",
        args: argv,
        truncated: false,
        killed: true,
        cancelled: true,
        durationMs: Date.now() - started,
      };
    }
    throw error;
  }
}

export interface JsonRun {
  result: RunResult;
  json: JsonValue | undefined;
  outputFile?: string;
  outputKept: boolean;
}

/**
 * Run an `ocr` JSON command.
 *
 * JSON is captured through `--output <file>` (never stdout) so a long review
 * cannot be truncated. A caller-supplied `output` is preserved; otherwise a
 * temp directory is created and removed afterwards.
 */
export type OcrAudience = "human" | "agent";

export async function runOcrJson(
  host: ExecHost,
  buildArgs: (outputFile: string, audience: OcrAudience) => string[],
  opts: RunOptions & { output?: string },
): Promise<JsonRun> {
  let dir: string | undefined;
  let outputFile: string;
  // A file left over from an earlier run must never be read as this run's result.
  // Remember its timestamp instead of deleting it: a failed run must not destroy it.
  let beforeMtime: number | undefined;
  if (opts.output !== undefined) {
    outputFile = opts.output;
    beforeMtime = await stat(outputFile).then(
      (info) => info.mtimeMs,
      () => undefined,
    );
  } else {
    dir = await mkdtemp(join(tmpdir(), "pi-ocr-"));
    outputFile = join(dir, "result.json");
  }

  try {
    // `audience human` is what makes ocr emit `[ocr] …` progress on stderr;
    // `agent` suppresses it. An explicit audience still wins.
    const audience = opts.audience ?? (opts.onStderrLine === undefined ? "agent" : "human");
    const args = buildArgs(outputFile, audience);
    const result = await runOcr(host, args, opts);
    let text = "";
    let fileInfo: Stats | undefined;
    try {
      fileInfo = await stat(outputFile);
    } catch {
      /* no file: fall back to stdout below */
    }
    if (fileInfo !== undefined && fileInfo.size > MAX_OUTPUT_BYTES) {
      throw new OcrError("parse", `ocr JSON output exceeds ${String(MAX_OUTPUT_BYTES)} bytes.`);
    }
    // An untouched file is a leftover from an earlier run, not this run's result.
    const fresh = beforeMtime === undefined || fileInfo?.mtimeMs !== beforeMtime;
    if (fileInfo !== undefined && fresh) {
      text = await readFile(outputFile, "utf8").catch(() => "");
    }
    if (text.trim().length === 0) text = result.stdout;

    const json = text.trim().length > 0 ? parseJsonLoose(text) : undefined;
    const sessionId = result.sessionId ?? extractSessionId(text);
    if (sessionId !== undefined) result.sessionId = sessionId;

    return {
      result,
      json,
      ...(opts.output !== undefined ? { outputFile } : {}),
      outputKept: opts.output !== undefined,
    };
  } finally {
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true });
    }
  }
}

/* -------------------------------------------------------------------------- */
/* Parsing                                                                    */
/* -------------------------------------------------------------------------- */

/**
 * Index of the bracket closing the one at `start`, or -1 when it never closes.
 * Brackets inside JSON strings are ignored, so a payload containing `}` in a
 * message cannot end the scan early.
 */
function matchingBracket(text: string, start: number): number {
  const stack: string[] = [];
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i += 1) {
    const char = text[i] as string;
    if (inString) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') inString = true;
    else if (char === "{" || char === "[") stack.push(char);
    else if (char === "}" || char === "]") {
      const open = stack.pop();
      if ((open === "{") !== (char === "}")) return -1;
      if (stack.length === 0) return i;
    }
  }
  return -1;
}

/** Parse JSON, tolerating log lines before and after the payload. */
/** Cap on the bracket positions `parseJsonLoose` will try; see the loop below. */
const MAX_JSON_CANDIDATES = 64;

export function parseJsonLoose(text: string): JsonValue {
  const trimmed = text.trim();
  if (trimmed.length === 0) throw new OcrError("parse", "ocr produced empty output.");
  try {
    return JSON.parse(trimmed) as JsonValue;
  } catch {
    /* scan for the payload below */
  }
  let tried = 0;
  for (let start = 0; start < trimmed.length; start += 1) {
    if (trimmed[start] !== "{" && trimmed[start] !== "[") continue;
    // Each candidate scans forward through the whole payload, so a truncated document
    // with many openers is quadratic: the real payload is always near the first opener.
    if (tried >= MAX_JSON_CANDIDATES) break;
    tried += 1;
    const end = matchingBracket(trimmed, start);
    if (end < 0) continue;
    try {
      return JSON.parse(trimmed.slice(start, end + 1)) as JsonValue;
    } catch {
      /* try the next candidate start */
    }
  }
  const snippet = trimmed.length > 200 ? `${trimmed.slice(0, 200)}…` : trimmed;
  throw new OcrError("parse", `Could not parse ocr JSON output: ${snippet}`);
}

/** Extract a resumable session id from stdout, stderr or JSON text. */
export function extractSessionId(...texts: readonly string[]): string | undefined {
  const joined = texts.join("\n");
  const targeted = [
    /--resume\s+([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i,
    /session[_\s-]?id["'\s:=]+([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i,
    /session["'\s:]+([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i,
  ];
  for (const re of targeted) {
    const match = re.exec(joined);
    if (match?.[1] !== undefined) return match[1];
  }
  return undefined;
}

const SEVERITIES: readonly Severity[] = ["critical", "high", "medium", "low"];

export function normalizeSeverity(value: unknown): Severity {
  if (typeof value !== "string") return "unknown";
  const lower = value.toLowerCase();
  return (SEVERITIES as readonly string[]).includes(lower) ? (lower as Severity) : "unknown";
}

export function severityRank(severity: Severity): number {
  switch (severity) {
    case "critical":
      return 0;
    case "high":
      return 1;
    case "medium":
      return 2;
    case "low":
      return 3;
    default:
      return 4;
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function firstString(record: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.trim().length > 0) return value;
  }
  return undefined;
}

function firstNumber(record: Record<string, unknown>, keys: readonly string[]): number | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "number" && Number.isFinite(value)) return value;
    if (typeof value === "string" && /^\d+$/.test(value)) return Number(value);
  }
  return undefined;
}

/**
 * Normalise one review comment. Accepts both the verified v1.14 schema
 * (path/content/start_line/end_line/suggestion_code) and common aliases.
 */
export function normalizeFinding(value: unknown): Finding | undefined {
  const record = asRecord(value);
  if (record === undefined) return undefined;
  const path = firstString(record, ["path", "file", "file_path", "filePath", "filename"]);
  if (path === undefined) return undefined;

  const title = firstString(record, ["title", "summary"]);
  const description = firstString(record, ["content", "message", "description", "body", "comment"]);
  const content = description ?? title;
  if (content === undefined) return undefined;

  const startLine =
    firstNumber(record, ["start_line", "startLine", "line", "line_start", "lineStart"]) ?? 0;
  const endLine = firstNumber(record, ["end_line", "endLine", "line_end", "lineEnd"]) ?? startLine;
  const severity = normalizeSeverity(record["severity"] ?? record["level"]);
  const category = firstString(record, ["category", "type"]);
  const suggestionCode = firstString(record, [
    "suggestion_code",
    "suggestionCode",
    "suggestion",
    "replacement",
    "fixed_code",
  ]);
  const existingCode = firstString(record, [
    "existing_code",
    "existingCode",
    "original_code",
    "code",
  ]);
  const thinking = firstString(record, ["thinking", "reasoning", "analysis"]);

  return {
    path,
    content,
    severity,
    ...(category !== undefined ? { category } : {}),
    startLine,
    endLine: Math.max(endLine, startLine),
    ...(suggestionCode !== undefined ? { suggestionCode } : {}),
    ...(existingCode !== undefined ? { existingCode } : {}),
    ...(thinking !== undefined ? { thinking } : {}),
  };
}

function normalizeSummary(value: unknown): ReviewSummary | undefined {
  const record = asRecord(value);
  if (record === undefined) return undefined;
  const filesReviewed = firstNumber(record, ["files_reviewed", "filesReviewed"]) ?? 0;
  const comments = firstNumber(record, ["comments"]) ?? 0;
  const totalTokens = firstNumber(record, ["total_tokens", "totalTokens"]) ?? 0;
  const inputTokens = firstNumber(record, ["input_tokens", "inputTokens"]) ?? 0;
  const outputTokens = firstNumber(record, ["output_tokens", "outputTokens"]) ?? 0;
  const elapsed = firstString(record, ["elapsed"]);
  const budgetExceeded = record["budget_exceeded"] === true || record["budgetExceeded"] === true;
  return {
    filesReviewed,
    comments,
    totalTokens,
    inputTokens,
    outputTokens,
    ...(elapsed !== undefined ? { elapsed } : {}),
    ...(budgetExceeded ? { budgetExceeded } : {}),
  };
}

function normalizeWarnings(value: unknown): OcrWarning[] {
  if (!Array.isArray(value)) return [];
  const out: OcrWarning[] = [];
  for (const item of value) {
    const record = asRecord(item);
    if (record === undefined) continue;
    out.push({
      type: firstString(record, ["type"]) ?? "warning",
      file: firstString(record, ["file", "path"]) ?? "",
      message: firstString(record, ["message", "content"]) ?? "",
    });
  }
  return out;
}

/** Parse `ocr review|scan --format json` into a stable shape. */
export function parseReview(raw: unknown): ParsedReview {
  const record = asRecord(raw);
  if (record === undefined) throw new OcrError("parse", "ocr JSON payload is not an object.");

  const comments = Array.isArray(record["comments"])
    ? record["comments"]
    : Array.isArray(record["findings"])
      ? record["findings"]
      : Array.isArray(record["issues"])
        ? record["issues"]
        : [];
  const findings = comments
    .map((item) => normalizeFinding(item))
    .filter((item): item is Finding => item !== undefined);

  const status = firstString(record, ["status"]) ?? "unknown";
  const reviewStatus = firstString(record, ["review_status", "reviewStatus"]);
  const message = firstString(record, ["message", "executionError", "execution_error"]);
  const sessionId =
    firstString(record, ["session_id", "sessionId"]) ?? extractSessionId(JSON.stringify(record));
  const summary = normalizeSummary(record["summary"]);

  return {
    status,
    ...(reviewStatus !== undefined ? { reviewStatus } : {}),
    ...(message !== undefined ? { message } : {}),
    ...(sessionId !== undefined ? { sessionId } : {}),
    ...(summary !== undefined ? { summary } : {}),
    warnings: normalizeWarnings(record["warnings"]),
    findings,
    raw: record,
  };
}

/** Parse `ocr review --preview --format json` / `ocr delegate preview`. */
export function parsePreview(raw: unknown): ParsedPreview {
  const record = asRecord(raw);
  if (record === undefined) throw new OcrError("parse", "ocr preview payload is not an object.");
  const filesRaw = Array.isArray(record["files"])
    ? record["files"]
    : Array.isArray(record["reviewable_files"])
      ? record["reviewable_files"]
      : [];
  const files: PreviewFile[] = [];
  for (const item of filesRaw) {
    const file = asRecord(item);
    if (file === undefined) continue;
    const path = firstString(file, ["path", "file"]);
    if (path === undefined) continue;
    files.push({
      path,
      status: firstString(file, ["status"]) ?? "modified",
      insertions: firstNumber(file, ["insertions"]) ?? 0,
      deletions: firstNumber(file, ["deletions"]) ?? 0,
      ...(typeof file["will_review"] === "boolean" ? { willReview: file["will_review"] } : {}),
    });
  }
  return {
    files,
    totalFiles: firstNumber(record, ["total_files"]) ?? files.length,
    reviewableCount: firstNumber(record, ["reviewable_count"]) ?? files.length,
    excludedCount: firstNumber(record, ["excluded_count"]) ?? 0,
    totalInsertions: firstNumber(record, ["total_insertions"]) ?? 0,
    totalDeletions: firstNumber(record, ["total_deletions"]) ?? 0,
    ...(firstString(record, ["repository"]) !== undefined
      ? { repository: firstString(record, ["repository"]) }
      : {}),
    ...(firstString(record, ["mode"]) !== undefined ? { mode: firstString(record, ["mode"]) } : {}),
  };
}

/**
 * Confidence filter: `high` keeps critical/high findings (the default),
 * `all` keeps everything.
 */
export function filterFindings<T extends { severity: Severity }>(
  findings: readonly T[],
  confidence: "high" | "all",
): T[] {
  if (confidence === "all") return [...findings];
  return findings.filter((f) => f.severity === "critical" || f.severity === "high");
}

export function sortFindings(findings: readonly Finding[]): Finding[] {
  return [...findings].sort((a, b) => {
    const bySeverity = severityRank(a.severity) - severityRank(b.severity);
    if (bySeverity !== 0) return bySeverity;
    const byPath = a.path.localeCompare(b.path);
    if (byPath !== 0) return byPath;
    return a.startLine - b.startLine;
  });
}

/* -------------------------------------------------------------------------- */
/* Toolchain probes                                                           */
/* -------------------------------------------------------------------------- */

export interface Version {
  major: number;
  minor: number;
  patch: number;
}

export function parseVersion(text: string): Version | undefined {
  const match = /(\d+)\.(\d+)\.(\d+)/.exec(text);
  if (match === null) return undefined;
  const [, major, minor, patch] = match;
  if (major === undefined || minor === undefined || patch === undefined) return undefined;
  return { major: Number(major), minor: Number(minor), patch: Number(patch) };
}

export function versionAtLeast(version: Version, min: Version): boolean {
  if (version.major !== min.major) return version.major > min.major;
  if (version.minor !== min.minor) return version.minor > min.minor;
  return version.patch >= min.patch;
}

export interface Probe {
  available: boolean;
  version?: string;
  /** False when the reported version is outside [MIN_OCR, MAX_OCR). */
  supported?: boolean;
  message?: string;
}

/** The flags and JSON shapes here are validated against this range. */
export const MIN_OCR: Version = { major: 1, minor: 14, patch: 0 };
/** Exclusive: a 2.x JSON contract is not assumed compatible. */
export const MAX_OCR: Version = { major: 2, minor: 0, patch: 0 };

/** Check `ocr` (and its version) without any LLM call. */
export async function probeOcr(host: ExecHost, cwd: string): Promise<Probe> {
  const bin = ocrBin();
  try {
    const result = await host.exec(bin, ["--version"], {
      cwd,
      timeout: 10_000,
      maxBuffer: 1024 * 1024,
    });
    const text = `${result.stdout ?? ""}${result.stderr ?? ""}`.trim();
    if ((result.code ?? 0) !== 0) {
      return {
        available: false,
        message: text || `\`${bin} --version\` exited ${String(result.code)}`,
      };
    }
    const label = text.split("\n")[0] ?? text;
    const version = parseVersion(text);
    if (version === undefined) {
      return {
        available: true,
        version: label,
        supported: false,
        message: `Could not parse the ocr version from "${label}". Supported: >=1.14 <2.`,
      };
    }
    const supported = versionAtLeast(version, MIN_OCR) && !versionAtLeast(version, MAX_OCR);
    if (!supported) {
      return {
        available: true,
        version: label,
        supported: false,
        message: `ocr ${String(version.major)}.${String(version.minor)}.${String(version.patch)} is outside the supported range >=1.14 <2.`,
      };
    }
    return { available: true, version: label, supported: true };
  } catch (error) {
    return {
      available: false,
      message:
        error instanceof OcrError
          ? error.message
          : `Could not run \`${bin}\`: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

export const MIN_GIT: Version = { major: 2, minor: 41, patch: 0 };

/** Check git and enforce the >= 2.41 requirement used by ocr. */
export async function probeGit(
  host: ExecHost,
  cwd: string,
): Promise<Probe & { supported?: boolean }> {
  try {
    const result = await host.exec("git", ["--version"], {
      cwd,
      timeout: 10_000,
      maxBuffer: 1024 * 1024,
    });
    const text = `${result.stdout ?? ""}${result.stderr ?? ""}`.trim();
    if ((result.code ?? 0) !== 0) {
      return { available: false, message: text || "git --version failed" };
    }
    const version = parseVersion(text);
    if (version === undefined) {
      return {
        available: true,
        version: text,
        supported: false,
        message: "Could not parse git version.",
      };
    }
    return {
      available: true,
      version: text.split("\n")[0] ?? text,
      supported: versionAtLeast(version, MIN_GIT),
      ...(versionAtLeast(version, MIN_GIT)
        ? {}
        : { message: `git ${version.major}.${version.minor} is older than the required 2.41.` }),
    };
  } catch (error) {
    return {
      available: false,
      supported: false,
      message: `git is not available: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}
