/**
 * High-level ocr workflows: review, scan, delegate, fix, loop, rules, config,
 * viewer and pull-request integration.
 *
 * The deterministic parts (file discovery, rule resolution, diff collection,
 * edit application) live here so they can be unit tested without an LLM.
 */

import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, fchmodSync, openSync } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  open,
  readFile,
  realpath,
  rename,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import {
  DEFAULT_QUICK_TIMEOUT_MS,
  buildConfigSetArgs,
  buildConfigUnsetArgs,
  buildDelegatePreviewArgs,
  buildDelegateRuleArgs,
  buildLlmTestArgs,
  buildReviewArgs,
  buildRulesCheckArgs,
  buildScanArgs,
  buildViewerArgs,
  filterFindings,
  ocrBin,
  parseJsonLoose,
  parsePreview,
  parseReview,
  runOcr,
  runOcrJson,
  sortFindings,
  type DelegateParams,
  type JsonRun,
  type ReviewParams,
  type ScanParams,
} from "./cli.ts";
import { spawnCollect } from "./spawn.ts";
import { createProgressSink, type ProgressDetail, type ProgressSink } from "./progress.ts";
import {
  OcrError,
  type ConfidenceFilter,
  type ExecHost,
  type ExecResultLike,
  type Finding,
  type JsonValue,
  type MergedRules,
  type ParsedPreview,
  type ParsedReview,
  type ReviewSummary,
  type RuleGroup,
  type RunResult,
} from "./types.ts";

export interface ModeContext {
  host: ExecHost;
  cwd: string;
  signal?: AbortSignal;
  onProgress?: (message: string) => void;
}

/**
 * One structured line per external call, only when `OCR_DEBUG=1`. Diagnostics
 * must never change behaviour or break a run, so failures are swallowed.
 */
export function debugEvent(event: Record<string, unknown>): void {
  const flag = process.env.OCR_DEBUG;
  if (flag !== "1" && flag !== "true") return;
  try {
    process.stderr.write(`${JSON.stringify({ at: new Date().toISOString(), ...event })}\n`);
  } catch {
    /* stderr may be closed; a debug line is never worth failing a review */
  }
}

/** Status sink for ocr's stderr stream; undefined when progress is off or unsupported. */ function progressSinkFor(
  mctx: ModeContext,
  detail: ProgressDetail | undefined,
  prefix: string,
): ProgressSink | undefined {
  if (detail === undefined || detail === "off" || mctx.onProgress === undefined) return undefined;
  return createProgressSink(mctx.onProgress, { detail, prefix });
}

export interface ReviewOutcome {
  parsed: ParsedReview;
  findings: Finding[];
  allFindings: Finding[];
  command: string[];
  elapsedMs: number;
  outputFile?: string;
  sessionId?: string;
  failed: boolean;
}

const LLM_TIMEOUT_MS = 30 * 60_000;

function tail(text: string, max = 1500): string {
  const trimmed = redactErrorText(text).trim();
  return trimmed.length <= max ? trimmed : `…${trimmed.slice(trimmed.length - max)}`;
}

/** Turn a failed run into an actionable error, including resume guidance. */
export function failureFromRun(result: RunResult, label: string): OcrError {
  const detail = tail(result.stderr.length > 0 ? result.stderr : result.stdout);
  const truncated = result.truncated ? " (output truncated)" : "";
  const resume =
    result.sessionId !== undefined
      ? `Session ${result.sessionId} was saved. Resume it with --resume ${result.sessionId}.`
      : undefined;
  if (result.cancelled === true) {
    return new OcrError(
      "cancelled",
      `${label} was cancelled.${detail && detail !== "cancelled" ? `\n${detail}` : ""}`,
      resume,
    );
  }
  if (result.killed) {
    return new OcrError(
      "timeout",
      `${label} was interrupted${truncated} after ${Math.round(result.durationMs / 1000)}s.${detail ? `\n${detail}` : ""}`,
      resume ?? "Re-run with a larger timeout, or pass output to keep partial results.",
    );
  }
  return new OcrError(
    "exit",
    `${label} failed (exit ${String(result.code)})${truncated}.${detail ? `\n${detail}` : ""}`,
    resume,
  );
}

function sessionHint(result: RunResult, parsed?: ParsedReview): string | undefined {
  return result.sessionId ?? parsed?.sessionId;
}

/* -------------------------------------------------------------------------- */
/* Review / scan                                                              */
/* -------------------------------------------------------------------------- */

export interface ReviewRunOptions {
  confidence?: ConfidenceFilter;
  timeoutMs?: number;
}

export async function performReview(
  mctx: ModeContext,
  params: ReviewParams,
  opts: ReviewRunOptions = {},
): Promise<ReviewOutcome> {
  const sink = progressSinkFor(mctx, params.progress, "ocr review: ");
  const onStderrLine = sink === undefined ? undefined : (line: string): void => sink.push(line);
  mctx.onProgress?.("ocr review: resolving diff and reviewable files…");
  const run: JsonRun = await runOcrJson(
    mctx.host,
    (outputFile, audience) => buildReviewArgs(params, outputFile, audience),
    {
      cwd: mctx.cwd,
      signal: mctx.signal,
      timeoutMs: opts.timeoutMs ?? LLM_TIMEOUT_MS,
      ...(params.output !== undefined ? { output: params.output } : {}),
      onStderrLine,
    },
  );
  sink?.flush();
  debugEvent({
    tool: "ocr",
    op: "review",
    argv: run.result.args,
    cwd: mctx.cwd,
    durationMs: run.result.durationMs,
    code: run.result.code,
    truncated: run.result.truncated,
    ...(run.result.cancelled === true ? { cancelled: true } : {}),
  });

  if (run.json === undefined) {
    if (!run.result.ok) throw failureFromRun(run.result, "ocr review");
    throw new OcrError("parse", "ocr review returned no JSON payload.");
  }

  const parsed = parseReview(run.json);
  const allFindings = sortFindings(parsed.findings);
  const findings = filterFindings(allFindings, opts.confidence ?? "high");
  const sessionId = sessionHint(run.result, parsed);

  if (!run.result.ok && parsed.findings.length === 0 && parsed.status === "unknown") {
    throw failureFromRun(run.result, "ocr review");
  }

  return {
    parsed,
    findings,
    allFindings,
    command: [ocrBin(), ...run.result.args],
    elapsedMs: run.result.durationMs,
    ...(run.outputFile !== undefined ? { outputFile: run.outputFile } : {}),
    ...(sessionId !== undefined ? { sessionId } : {}),
    failed: !run.result.ok || parsed.status === "failed",
  };
}

export async function performScan(
  mctx: ModeContext,
  params: ScanParams,
  opts: ReviewRunOptions = {},
): Promise<ReviewOutcome> {
  const sink = progressSinkFor(mctx, params.progress, "ocr scan: ");
  const onStderrLine = sink === undefined ? undefined : (line: string): void => sink.push(line);
  mctx.onProgress?.("ocr scan: discovering files…");
  const run = await runOcrJson(
    mctx.host,
    (outputFile, audience) => buildScanArgs(params, outputFile, audience),
    {
      cwd: mctx.cwd,
      signal: mctx.signal,
      timeoutMs: opts.timeoutMs ?? LLM_TIMEOUT_MS,
      ...(params.output !== undefined ? { output: params.output } : {}),
      onStderrLine,
    },
  );
  sink?.flush();
  debugEvent({
    tool: "ocr",
    op: "scan",
    argv: run.result.args,
    cwd: mctx.cwd,
    durationMs: run.result.durationMs,
    code: run.result.code,
    truncated: run.result.truncated,
    ...(run.result.cancelled === true ? { cancelled: true } : {}),
  });

  if (run.json === undefined) {
    if (!run.result.ok) throw failureFromRun(run.result, "ocr scan");
    throw new OcrError("parse", "ocr scan returned no JSON payload.");
  }

  const parsed = parseReview(run.json);
  const allFindings = sortFindings(parsed.findings);
  const findings = filterFindings(allFindings, opts.confidence ?? "high");
  const sessionId = sessionHint(run.result, parsed);
  if (!run.result.ok && parsed.findings.length === 0 && parsed.status === "unknown") {
    throw failureFromRun(run.result, "ocr scan");
  }
  return {
    parsed,
    findings,
    allFindings,
    command: [ocrBin(), ...run.result.args],
    elapsedMs: run.result.durationMs,
    ...(run.outputFile !== undefined ? { outputFile: run.outputFile } : {}),
    ...(sessionId !== undefined ? { sessionId } : {}),
    failed: !run.result.ok || parsed.status === "failed",
  };
}

export interface PreviewOutcome {
  preview: ParsedPreview;
  command: string[];
}

export async function performReviewPreview(
  mctx: ModeContext,
  params: ReviewParams,
): Promise<PreviewOutcome> {
  mctx.onProgress?.("ocr review: listing reviewable files…");
  const run = await runOcrJson(
    mctx.host,
    (outputFile) => buildReviewArgs({ ...params, preview: true }, outputFile),
    { cwd: mctx.cwd, signal: mctx.signal, timeoutMs: DEFAULT_QUICK_TIMEOUT_MS },
  );
  if (run.json === undefined) {
    if (!run.result.ok) throw failureFromRun(run.result, "ocr review --preview");
    throw new OcrError("parse", "ocr review --preview returned no JSON payload.");
  }
  return { preview: parsePreview(run.json), command: [ocrBin(), ...run.result.args] };
}

export async function performScanPreview(
  mctx: ModeContext,
  params: ScanParams,
): Promise<PreviewOutcome> {
  mctx.onProgress?.("ocr scan: listing files to scan…");
  const run = await runOcrJson(
    mctx.host,
    (outputFile) => buildScanArgs({ ...params, preview: true }, outputFile),
    { cwd: mctx.cwd, signal: mctx.signal, timeoutMs: DEFAULT_QUICK_TIMEOUT_MS },
  );
  if (run.json === undefined) {
    if (!run.result.ok) throw failureFromRun(run.result, "ocr scan --preview");
    throw new OcrError("parse", "ocr scan --preview returned no JSON payload.");
  }
  return { preview: parsePreview(run.json), command: [ocrBin(), ...run.result.args] };
}

/* -------------------------------------------------------------------------- */
/* Delegate mode (deterministic discovery, pi model reviews)                   */
/* -------------------------------------------------------------------------- */

export interface DelegatePacket {
  mode: string;
  repository?: string;
  files: ParsedPreview["files"];
  rules: MergedRules[];
  diff: string;
  diffTruncated: boolean;
  omittedFiles: string[];
  command: string[];
  ruleCommand?: string;
}

const MAX_DELEGATE_DIFF_BYTES = 200_000;
const RULE_CHUNK = 40;

async function gatherDiff(
  mctx: ModeContext,
  params: DelegateParams,
  paths: readonly string[],
): Promise<{ diff: string; truncated: boolean; command: string[] }> {
  if (paths.length === 0) return { diff: "", truncated: false, command: [] };
  const cwd = mctx.cwd;

  if (params.commit !== undefined) {
    const args = ["show", "--no-color", "--format=", params.commit, "--", ...paths];
    const result = await runGit(mctx, args);
    return limitDiff(result, args);
  }
  if (params.from !== undefined) {
    const to = params.to ?? "HEAD";
    const args = ["diff", "--no-color", `${params.from}...${to}`, "--", ...paths];
    const result = await runGit(mctx, args);
    return limitDiff(result, args);
  }
  if (params.to !== undefined) {
    // `--to` alone means "from <to> to the working tree". Without this branch the
    // packet below would describe uncommitted changes while ocr scoped itself to
    // `--to`, so the model would review a different change than the run claims.
    const args = ["diff", "--no-color", params.to, "--", ...paths];
    const result = await runGit(mctx, args);
    return limitDiff(result, args);
  }
  const tracked = await runGit(mctx, ["diff", "--no-color", "HEAD", "--", ...paths]);
  const untracked = await runGit(mctx, [
    "ls-files",
    "-z",
    "--others",
    "--exclude-standard",
    "--",
    ...paths,
  ]);
  let diff = tracked.stdout;
  let skipped = false;
  // `-z` keeps non-ASCII paths intact: the default C-quoting escapes `docs/café.md`
  // into a string that cannot be stat'ed, so the file vanished without a trace.
  for (const file of untracked.stdout.split("\0").filter(Boolean)) {
    // Stop reading once the packet is already over the cap instead of pulling every
    // remaining untracked file into memory and trimming afterwards.
    if (Buffer.byteLength(diff, "utf8") >= MAX_DELEGATE_DIFF_BYTES) {
      skipped = true;
      continue;
    }
    try {
      const path = join(cwd, file);
      if ((await stat(path)).size > MAX_DELEGATE_DIFF_BYTES) {
        skipped = true;
        continue;
      }
      const content = await readFile(path, "utf8");
      diff += `\ndiff --git a/${file} b/${file}\nnew file mode 100644\n--- /dev/null\n+++ b/${file}\n`;
      diff += content
        .split("\n")
        .map((line) => `+${line}`)
        .join("\n");
      diff += "\n";
    } catch {
      /* unreadable untracked file (binary or permissions): skip */
      skipped = true;
    }
  }
  const limited = limitDiff({ ...tracked, stdout: diff }, tracked.args);
  // A skipped untracked file makes the packet incomplete; say so rather than letting
  // the reader assume the diff it was given is the whole change.
  return skipped ? { ...limited, truncated: true } : limited;
}

function limitDiff(
  result: RunResult,
  args: readonly string[],
): { diff: string; truncated: boolean; command: string[] } {
  if (!result.ok) {
    throw failureFromRun(result, "git diff");
  }
  const bytes = Buffer.byteLength(result.stdout, "utf8");
  if (bytes <= MAX_DELEGATE_DIFF_BYTES) {
    return { diff: result.stdout, truncated: false, command: ["git", ...args] };
  }
  const slice = Buffer.from(result.stdout, "utf8")
    .subarray(0, MAX_DELEGATE_DIFF_BYTES)
    .toString("utf8");
  return {
    diff: `${slice}\n…[diff truncated at ${MAX_DELEGATE_DIFF_BYTES} bytes]`,
    truncated: true,
    command: ["git", ...args],
  };
}

async function runGit(mctx: ModeContext, args: readonly string[]): Promise<RunResult> {
  const started = Date.now();
  try {
    const result = await mctx.host.exec("git", [...args], {
      cwd: mctx.cwd,
      signal: mctx.signal,
      timeout: DEFAULT_QUICK_TIMEOUT_MS,
      maxBuffer: 32 * 1024 * 1024,
    });
    const normalized: RunResult = {
      ok: (result.code ?? 0) === 0,
      code: result.code ?? 0,
      stdout: result.stdout ?? "",
      stderr: result.stderr ?? "",
      args: [...args],
      truncated: result.truncated === true,
      killed: result.killed === true,
      durationMs: Date.now() - started,
    };
    debugEvent({
      tool: "git",
      argv: ["git", ...args],
      cwd: mctx.cwd,
      durationMs: normalized.durationMs,
      code: normalized.code,
      truncated: normalized.truncated,
    });
    return normalized;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (mctx.signal?.aborted === true) {
      throw new OcrError("cancelled", `git ${args[0] ?? ""} was cancelled.`.trim());
    }
    // Only a genuinely missing binary is `missing-git`; a timeout, abort or a
    // permission error is a different failure and must keep its own kind.
    if (/ENOENT|not found|no such file/iu.test(message)) {
      throw new OcrError(
        "missing-git",
        `git is required for delegation mode: ${message}`,
        "Install git >= 2.41.",
      );
    }
    if (/timed? ?out|ETIMEDOUT/iu.test(message)) {
      throw new OcrError(
        "timeout",
        `git ${args[0] ?? ""} timed out: ${message}`.trim(),
        "Retry, or raise the git timeout for a very large repository.",
      );
    }
    throw new OcrError(
      "exit",
      `git ${args[0] ?? ""} failed: ${message}`.trim(),
      "Check that git can read this repository and that the ref exists.",
    );
  }
}

/** Resolve deterministic context for delegation mode (no LLM calls). */
export async function buildDelegatePacket(
  mctx: ModeContext,
  params: DelegateParams,
): Promise<DelegatePacket> {
  mctx.onProgress?.("ocr delegate: discovering reviewable files…");
  // Preview, rules and the diff must all describe the same checkout. Resolve a
  // relative `--repo` once, against the session cwd, so ocr and git agree.
  const workspace = params.repo !== undefined ? resolve(mctx.cwd, params.repo) : mctx.cwd;
  const scope: DelegateParams = { ...params, repo: workspace };
  const localCtx: ModeContext = workspace === mctx.cwd ? mctx : { ...mctx, cwd: workspace };
  const previewRun = await runOcr(mctx.host, buildDelegatePreviewArgs(scope), {
    cwd: mctx.cwd,
    signal: mctx.signal,
    timeoutMs: DEFAULT_QUICK_TIMEOUT_MS,
  });
  if (!previewRun.ok) throw failureFromRun(previewRun, "ocr delegate preview");
  const preview = parsePreview(parseJsonLoose(previewRun.stdout));

  const paths = preview.files.map((f) => f.path);
  mctx.onProgress?.(`ocr delegate: resolving rules for ${String(paths.length)} file(s)…`);
  const { groups, commands } = await fetchRuleGroups(localCtx, paths, scope);
  const rules = mergeRuleGroups(groups);

  mctx.onProgress?.("collecting diff for the active model…");
  const diff = await gatherDiff(localCtx, scope, paths);

  return {
    mode:
      preview.mode ??
      (params.commit !== undefined ? "commit" : params.from !== undefined ? "range" : "workspace"),
    ...(preview.repository !== undefined ? { repository: preview.repository } : {}),
    files: preview.files,
    rules,
    diff: diff.diff,
    diffTruncated: diff.truncated,
    omittedFiles: paths.filter((path) => !rules.some((rule) => rule.files.includes(path))),
    command: [ocrBin(), ...previewRun.args],
    ...(commands[0] !== undefined ? { ruleCommand: commands[0].join(" ") } : {}),
  };
}

export async function fetchRuleGroups(
  mctx: ModeContext,
  paths: readonly string[],
  params: DelegateParams,
): Promise<{ groups: RuleGroup[]; commands: string[][] }> {
  const groups: RuleGroup[] = [];
  const commands: string[][] = [];
  for (let i = 0; i < paths.length; i += RULE_CHUNK) {
    const chunk = paths.slice(i, i + RULE_CHUNK);
    const result = await runOcr(mctx.host, buildDelegateRuleArgs(chunk, params), {
      cwd: mctx.cwd,
      signal: mctx.signal,
      timeoutMs: DEFAULT_QUICK_TIMEOUT_MS,
    });
    commands.push([ocrBin(), ...result.args]);
    if (!result.ok) throw failureFromRun(result, "ocr delegate rule");
    const payload = parseJsonLoose(result.stdout);
    const record =
      typeof payload === "object" && payload !== null && !Array.isArray(payload)
        ? (payload as Record<string, JsonValue>)
        : {};
    const rawGroups = Array.isArray(record["groups"]) ? record["groups"] : [];
    for (const item of rawGroups) {
      if (typeof item !== "object" || item === null || Array.isArray(item)) continue;
      const group = item as Record<string, JsonValue>;
      const files = Array.isArray(group["files"])
        ? group["files"].filter((f): f is string => typeof f === "string")
        : [];
      groups.push({
        groupId: typeof group["group_id"] === "number" ? group["group_id"] : groups.length + 1,
        source: typeof group["source"] === "string" ? group["source"] : "unknown",
        pattern: typeof group["pattern"] === "string" ? group["pattern"] : "",
        files,
        rule: typeof group["rule"] === "string" ? group["rule"] : "",
      });
    }
  }
  return { groups, commands };
}

/** Merge identical rule bodies (ocr emits one group per pattern). */
export function mergeRuleGroups(groups: readonly RuleGroup[]): MergedRules[] {
  const byRule = new Map<string, MergedRules>();
  for (const group of groups) {
    const existing = byRule.get(group.rule);
    if (existing === undefined) {
      byRule.set(group.rule, {
        rule: group.rule,
        files: [...group.files],
        sources: [group.source],
        patterns: group.pattern ? [group.pattern] : [],
      });
      continue;
    }
    for (const file of group.files) {
      if (!existing.files.includes(file)) existing.files.push(file);
    }
    if (!existing.sources.includes(group.source)) existing.sources.push(group.source);
    if (group.pattern && !existing.patterns.includes(group.pattern))
      existing.patterns.push(group.pattern);
  }
  return [...byRule.values()];
}

export function renderRuleGroups(rules: readonly MergedRules[]): string {
  if (rules.length === 0) return "_No review rules resolved._";
  return rules
    .map((entry, index) => {
      const files =
        entry.files.length <= 8
          ? entry.files.join(", ")
          : `${entry.files.slice(0, 8).join(", ")} … (+${String(entry.files.length - 8)})`;
      return [
        `#### Rule ${String(index + 1)} (${entry.sources.join(", ") || "unknown"} · ${entry.patterns.join(", ") || "n/a"})`,
        `Applies to: ${files}`,
        "",
        entry.rule,
      ].join("\n");
    })
    .join("\n\n");
}

/** Build the prompt handed to pi's active model in delegation mode. */
export function renderDelegatePrompt(packet: DelegatePacket, confidence: ConfidenceFilter): string {
  const fileList = packet.files.map(
    (f) => `- ${f.path} (${f.status}, +${String(f.insertions)}/−${String(f.deletions)})`,
  );
  return [
    "# Delegated code review (Open Code Review context, pi model)",
    "",
    "You are the reviewer for the following change. The file list, diff range and",
    "review rules below come from ocr's deterministic pipeline; no OCR LLM call was",
    "made and no second model configuration is needed.",
    "",
    `Mode: ${packet.mode}${packet.repository ? ` · repo: ${packet.repository}` : ""}`,
    `Confidence filter: ${confidence === "high" ? "high and critical findings only" : "all findings"}`,
    "",
    "## Reviewable files",
    fileList.length > 0 ? fileList.join("\n") : "_None._",
    "",
    "## Resolved rules",
    renderRuleGroups(packet.rules),
    "",
    `## Diff${packet.diffTruncated ? " (truncated)" : ""}`,
    "```diff",
    packet.diff.trim().length > 0 ? packet.diff : "(no diff available)",
    "```",
    "",
    "## Instructions",
    "- Report only issues introduced or exposed by this change.",
    "- For each finding give `path:line`, a severity (`critical|high|medium|low`), a category,",
    "  the problem, and a concrete fix. Cite code from the diff.",
    `- ${confidence === "high" ? "Skip style nitpicks and low-confidence guesses." : "Include lower-severity findings, labelled clearly."}`,
    "- Do not modify files; this is a review.",
  ].join("\n");
}

/* -------------------------------------------------------------------------- */
/* Fixes                                                                      */
/* -------------------------------------------------------------------------- */

export interface FixOutcome {
  finding: Finding;
  status: "applied" | "skipped";
  reason?: string;
}

export interface FixFailure {
  path: string;
  reason: string;
}

export interface FixReport {
  applied: FixOutcome[];
  skipped: FixOutcome[];
  /** Files whose edit was planned but not written (conflict or write error). */
  failed: FixFailure[];
  files: string[];
  dryRun: boolean;
}

/** Resolve a repo-relative path, refusing anything outside the workspace. */
export function workspacePath(cwd: string, rel: string): string | undefined {
  if (isAbsolute(rel)) return undefined;
  const root = resolve(cwd);
  const abs = resolve(root, rel);
  if (abs !== root && !abs.startsWith(`${root}${sep}`)) return undefined;
  return abs;
}

/** Serialize fixes per workspace: two calls must not interleave one read-modify-write. */
const workspaceLocks = new Map<string, Promise<void>>();

async function withWorkspaceLock<T>(root: string, run: () => Promise<T>): Promise<T> {
  const key = resolve(root);
  const previous = workspaceLocks.get(key) ?? Promise.resolve();
  const result = previous.then(run, run);
  const tail = result.then(
    () => undefined,
    () => undefined,
  );
  workspaceLocks.set(key, tail);
  try {
    return await result;
  } finally {
    if (workspaceLocks.get(key) === tail) workspaceLocks.delete(key);
  }
}

class FileChangedError extends Error {
  constructor() {
    super("file changed on disk while fixing");
    this.name = "FileChangedError";
  }
}

/**
 * Prove the parent really is under the workspace. The string check in
 * `workspacePath` cannot see `dir/link -> /etc`, but `realpath` can.
 */
async function resolveContainedPath(
  root: string,
  abs: string,
): Promise<{ path: string } | { reason: string }> {
  const realRoot = await realpath(root).catch(() => undefined);
  if (realRoot === undefined) return { reason: "workspace root is not accessible" };
  const parent = await realpath(dirname(abs)).catch(() => undefined);
  if (parent === undefined) return { reason: "file not readable" };
  if (parent !== realRoot && !parent.startsWith(`${realRoot}${sep}`)) {
    return { reason: "path escapes the workspace through a symbolic link" };
  }
  return { path: join(parent, basename(abs)) };
}

function lineAt(content: string, index: number): number {
  return content.slice(0, index).split("\n").length;
}

/** Find the block to replace, accepting CRLF files and the reported line. */
export function locateBlock(
  content: string,
  block: string,
  startLine: number,
): { index: number; length: number } | undefined {
  const normalized = block.replace(/\r\n/g, "\n");
  const candidates = [normalized];
  if (content.includes("\r\n")) candidates.push(normalized.replace(/\n/g, "\r\n"));

  for (const candidate of candidates) {
    // An empty block would match at index 0 forever.
    if (candidate.length === 0) continue;
    let index = content.indexOf(candidate);
    if (index < 0) continue;
    const matches: number[] = [];
    while (index >= 0) {
      matches.push(index);
      index = content.indexOf(candidate, index + candidate.length);
    }
    if (matches.length === 1) return { index: matches[0] as number, length: candidate.length };
    // Several matches: the reported line may only decide when it is *alone* in the
    // window. Taking the first nearby match would edit the wrong occurrence.
    const near = matches.filter((m) => Math.abs(lineAt(content, m) - startLine) <= 2);
    if (near.length === 1) return { index: near[0] as number, length: candidate.length };
  }
  return undefined;
}

/** Write beside the target then rename, so an interrupted run cannot truncate it. */
async function writeFileAtomic(
  file: string,
  content: string,
  expected?: { mtimeMs: number; size: number },
): Promise<void> {
  const existing = await stat(file).catch(() => undefined);
  if (
    expected !== undefined &&
    (existing === undefined ||
      existing.mtimeMs !== expected.mtimeMs ||
      existing.size !== expected.size)
  ) {
    throw new FileChangedError();
  }
  // O_EXCL plus a random suffix: two concurrent fixes never share a temp file.
  const tmp = `${file}.ocr-tmp-${randomUUID()}`;
  try {
    await writeFile(tmp, content, {
      encoding: "utf8",
      flag: "wx",
      mode: existing?.mode ?? 0o644,
    });
    // `writeFile` mode is filtered by umask; copy the original mode exactly.
    if (existing !== undefined) await chmod(tmp, existing.mode & 0o7777);
    await rename(tmp, file);
  } catch (error) {
    await unlink(tmp).catch(() => undefined);
    throw error;
  }
}

/** Apply findings that carry both `existing_code` and `suggestion_code`. */
export async function applyFixes(
  mctx: { cwd: string },
  findings: readonly Finding[],
  opts: { confidence?: ConfidenceFilter; dryRun?: boolean; workspace?: string } = {},
): Promise<FixReport> {
  const confidence = opts.confidence ?? "high";
  const dryRun = opts.dryRun === true;
  // Findings are relative to the reviewed root, which is `--repo` when given.
  // Resolve a relative `--repo` against the session cwd, not process.cwd().
  const root = opts.workspace !== undefined ? resolve(mctx.cwd, opts.workspace) : mctx.cwd;
  const all = sortFindings(findings);
  const selected = filterFindings(all, confidence);
  const applied: FixOutcome[] = [];
  const failed: FixFailure[] = [];
  const skipped: FixOutcome[] = all
    .filter((finding) => !selected.includes(finding))
    .map((finding) => ({
      finding,
      status: "skipped" as const,
      reason: `below the ${confidence} confidence threshold`,
    }));
  const changedFiles: string[] = [];

  const byFile = new Map<string, Finding[]>();
  for (const finding of selected) {
    const list = byFile.get(finding.path) ?? [];
    list.push(finding);
    byFile.set(finding.path, list);
  }

  return withWorkspaceLock(root, async () => {
    for (const [rel, fileFindings] of byFile) {
      // Cheap and independent of the filesystem: a finding with no replacement is
      // not fixable even if its path is stale.
      if (
        fileFindings.every((f) => f.suggestionCode === undefined || f.existingCode === undefined)
      ) {
        for (const finding of fileFindings) {
          skipped.push({
            finding,
            status: "skipped",
            reason: "no existing_code/suggestion_code (not auto-fixable)",
          });
        }
        continue;
      }
      const textual = workspacePath(root, rel);
      if (textual === undefined) {
        for (const finding of fileFindings) {
          skipped.push({ finding, status: "skipped", reason: "path escapes the workspace" });
        }
        continue;
      }
      // `workspacePath` compares text only: a symlink tracked inside the repo can still
      // point outside it, so resolve the parent and re-check containment.
      const resolved = await resolveContainedPath(root, textual);
      if ("reason" in resolved) {
        for (const finding of fileFindings) {
          skipped.push({ finding, status: "skipped", reason: resolved.reason });
        }
        continue;
      }
      const abs = resolved.path;
      if (
        await lstat(abs).then(
          (info) => info.isSymbolicLink(),
          () => false,
        )
      ) {
        for (const finding of fileFindings) {
          skipped.push({
            finding,
            status: "skipped",
            reason: "path is a symbolic link; not writing through it",
          });
        }
        continue;
      }

      // Stat *before* reading: if the file changes between these two calls, the
      // snapshot predates the content we hold, and the atomic write rejects it.
      const before = await stat(abs).catch(() => undefined);
      let content: string;
      try {
        content = await readFile(abs, "utf8");
      } catch {
        for (const finding of fileFindings) {
          skipped.push({ finding, status: "skipped", reason: "file not readable" });
        }
        continue;
      }

      // Bottom-up: replacing a lower block cannot shift the reported line of an
      // earlier finding, so `locateBlock`'s window keeps matching.
      const ordered = [...fileFindings].sort((a, b) => b.startLine - a.startLine);
      const fileApplied: FixOutcome[] = [];
      for (const finding of ordered) {
        if (finding.suggestionCode === undefined || finding.existingCode === undefined) {
          skipped.push({ finding, status: "skipped", reason: "no proposed replacement" });
          continue;
        }
        const located = locateBlock(content, finding.existingCode, finding.startLine);
        const replacement = content.includes("\r\n")
          ? finding.suggestionCode.replace(/\r?\n/g, "\r\n")
          : finding.suggestionCode.replace(/\r\n/g, "\n");
        if (located === undefined) {
          skipped.push({
            finding,
            status: "skipped",
            reason: "existing code not found (or ambiguous) at the reported location",
          });
          continue;
        }
        content =
          content.slice(0, located.index) +
          replacement +
          content.slice(located.index + located.length);
        fileApplied.push({ finding, status: "applied" });
      }

      if (fileApplied.length === 0) continue;
      if (dryRun) {
        applied.push(...fileApplied);
        changedFiles.push(rel);
        continue;
      }
      try {
        await writeFileAtomic(
          abs,
          content,
          before === undefined ? undefined : { mtimeMs: before.mtimeMs, size: before.size },
        );
        applied.push(...fileApplied);
        changedFiles.push(rel);
      } catch (error) {
        const reason =
          error instanceof FileChangedError
            ? "file changed on disk while fixing; edit not written"
            : `write failed: ${error instanceof Error ? error.message : String(error)}`;
        failed.push({ path: rel, reason });
        // The edit was only planned; do not report it as applied.
        for (const outcome of fileApplied) {
          skipped.push({
            finding: outcome.finding,
            status: "skipped",
            reason: `not written: ${reason}`,
          });
        }
      }
    }

    return { applied, skipped, failed, files: changedFiles, dryRun };
  });
}

/* -------------------------------------------------------------------------- */
/* Fix-and-re-review loop                                                     */
/* -------------------------------------------------------------------------- */

export function fingerprintFinding(finding: Finding): string {
  const body = finding.content.toLowerCase().replace(/\s+/g, " ").trim();
  return createHash("sha1")
    .update(`${finding.path}\u0000${finding.category ?? ""}\u0000${body}`)
    .digest("hex")
    .slice(0, 16);
}

export interface FindingDelta {
  resolved: Finding[];
  introduced: Finding[];
  persisting: Finding[];
}

export function diffFindings(
  previous: readonly Finding[],
  current: readonly Finding[],
): FindingDelta {
  const prev = new Map(previous.map((f) => [fingerprintFinding(f), f]));
  const next = new Map(current.map((f) => [fingerprintFinding(f), f]));
  const resolved = [...prev.entries()].filter(([key]) => !next.has(key)).map(([, f]) => f);
  const introduced = [...next.entries()].filter(([key]) => !prev.has(key)).map(([, f]) => f);
  const persisting = [...next.entries()].filter(([key]) => prev.has(key)).map(([, f]) => f);
  return { resolved, introduced, persisting };
}

export function loopDecision(input: {
  round: number;
  maxRounds: number;
  remaining: number;
  fixable: number;
  stopOnClean?: boolean;
  applied: number;
}): { stop: boolean; reason: string } {
  if (input.remaining === 0) {
    if (input.stopOnClean !== false) return { stop: true, reason: "clean" };
    // Re-run clean reviews until maxRounds to confirm stability.
    return input.round >= input.maxRounds
      ? { stop: true, reason: "clean (max rounds reached)" }
      : { stop: false, reason: "clean (stopOnClean disabled)" };
  }
  if (input.fixable === 0) return { stop: true, reason: "no fixable findings" };
  if (input.applied === 0) return { stop: true, reason: "no fixes were applied" };
  if (input.round >= input.maxRounds) return { stop: true, reason: "max rounds reached" };
  return { stop: false, reason: "continue" };
}

export interface LoopRound {
  round: number;
  verification: boolean;
  findings: number;
  fixable: number;
  applied: number;
  resolved: number;
  introduced: number;
  remaining: number;
  note: string;
}

export interface LoopOutcome {
  rounds: LoopRound[];
  findings: Finding[];
  applied: number;
  stoppedBecause: string;
  command: string[];
  sessionId?: string;
}

export interface LoopParams {
  mode: "review" | "scan";
  review: ReviewParams;
  scan: ScanParams;
  maxRounds?: number;
  stopOnClean?: boolean;
  includeLowConfidence?: boolean;
}

function clampRounds(value: number | undefined): number {
  if (value === undefined) return 3;
  if (!Number.isInteger(value)) throw new OcrError("input", "maxRounds must be an integer 1..5.");
  return Math.min(5, Math.max(1, value));
}

export async function runLoopMode(mctx: ModeContext, params: LoopParams): Promise<LoopOutcome> {
  const maxRounds = clampRounds(params.maxRounds);
  // Fixes land in the working tree, never in history, so a fixed revision can only ever
  // report the same findings again: refuse instead of burning rounds on a stale scope.
  if (
    params.review.commit !== undefined ||
    params.review.from !== undefined ||
    params.review.to !== undefined
  ) {
    throw new OcrError(
      "input",
      "The fix loop reviews the working tree, so --commit, --from and --to cannot be used with it. Run /ocr-review for a fixed revision, or /ocr-loop without a range.",
    );
  }
  const confidence: ConfidenceFilter = params.includeLowConfidence === true ? "all" : "high";
  const workspace = (params.mode === "scan" ? params.scan.repo : params.review.repo) ?? mctx.cwd;
  const runOnce = (): Promise<ReviewOutcome> =>
    params.mode === "scan"
      ? performScan(mctx, params.scan, { confidence })
      : performReview(mctx, params.review, { confidence });

  const rounds: LoopRound[] = [];
  let previous: Finding[] = [];
  let latest: ReviewOutcome | undefined;
  let appliedTotal = 0;
  let stoppedBecause = "max rounds reached";
  let lastApplied = 0;

  for (let round = 1; round <= maxRounds; round++) {
    mctx.onProgress?.(`round ${String(round)}/${String(maxRounds)}: reviewing…`);
    const outcome = await runOnce();
    latest = outcome;
    const current = outcome.findings;
    const delta = diffFindings(previous, current);
    const fixable = current.filter(
      (f) => f.suggestionCode !== undefined && f.existingCode !== undefined,
    ).length;

    mctx.onProgress?.(`round ${String(round)}: applying ${String(fixable)} fix(es)…`);
    const report = await applyFixes(mctx, current, { confidence, workspace });
    appliedTotal += report.applied.length;
    lastApplied = report.applied.length;

    const decision = loopDecision({
      round,
      maxRounds,
      remaining: current.length - report.applied.length,
      fixable,
      applied: report.applied.length,
      stopOnClean: params.stopOnClean !== false,
    });

    rounds.push({
      round,
      verification: false,
      findings: current.length,
      fixable,
      applied: report.applied.length,
      resolved: delta.resolved.length,
      introduced: delta.introduced.length,
      remaining: current.length - report.applied.length,
      note:
        report.skipped.length > 0
          ? `${String(report.skipped.length)} finding(s) not auto-fixable`
          : decision.reason,
    });

    previous = current;
    if (decision.stop) {
      stoppedBecause = decision.reason;
      break;
    }
    if (round === maxRounds) stoppedBecause = "max rounds reached";
  }

  // Verify the last applied batch so the loop reports real closure, not intent.
  if (lastApplied > 0 && latest !== undefined) {
    mctx.onProgress?.("verification review after fixes…");
    const verify = await runOnce();
    latest = verify;
    const delta = diffFindings(previous, verify.findings);
    rounds.push({
      round: rounds.length + 1,
      verification: true,
      findings: verify.findings.length,
      fixable: 0,
      applied: 0,
      resolved: delta.resolved.length,
      introduced: delta.introduced.length,
      remaining: verify.findings.length,
      note: verify.findings.length === 0 ? "verified clean" : "remaining findings",
    });
    if (verify.findings.length === 0) stoppedBecause = "verified clean";
    else if (delta.introduced.length > 0)
      stoppedBecause = `${stoppedBecause} (${String(delta.introduced.length)} new finding(s) after fixes)`;
    else
      stoppedBecause = `${stoppedBecause} (${String(verify.findings.length)} finding(s) still present after fixes)`;
  }

  if (latest === undefined) throw new OcrError("exit", "Loop produced no review rounds.");

  return {
    rounds,
    findings: latest.findings,
    applied: appliedTotal,
    stoppedBecause,
    command: latest.command,
    ...(latest.sessionId !== undefined ? { sessionId: latest.sessionId } : {}),
  };
}

/* -------------------------------------------------------------------------- */
/* Rules                                                                      */
/* -------------------------------------------------------------------------- */

export interface RulesCheck {
  path: string;
  text: string;
  ok: boolean;
}

export async function checkRules(
  mctx: ModeContext,
  paths: readonly string[],
  opts: { repo?: string; rule?: string } = {},
): Promise<RulesCheck[]> {
  const out: RulesCheck[] = [];
  for (const path of paths) {
    const result = await runOcr(mctx.host, buildRulesCheckArgs(path, opts), {
      cwd: mctx.cwd,
      signal: mctx.signal,
      timeoutMs: DEFAULT_QUICK_TIMEOUT_MS,
    });
    const text = (result.stdout.trim() || result.stderr.trim() || "(no rule output)").trim();
    out.push({ path, text, ok: result.ok });
  }
  return out;
}

export function ruleTemplate(): JsonValue {
  return {
    rules: [
      {
        path: "**/*.{ts,tsx,js,jsx}",
        rule: [
          "#### Project Rules",
          "- Describe the invariants reviewers must enforce for these files.",
          "- Each bullet should be checkable from the diff alone.",
        ].join("\n"),
        merge_system_rule: true,
      },
    ],
  };
}

export interface ScaffoldResult {
  path: string;
  created: boolean;
  content: JsonValue;
}

/** Create `.opencodereview/rule.json` (project) or `~/.opencodereview/rule.json`. */
export async function scaffoldRuleFile(opts: {
  cwd: string;
  scope: "project" | "global";
  overwrite?: boolean;
  home?: string;
}): Promise<ScaffoldResult> {
  const base = opts.scope === "global" ? (opts.home ?? homedir()) : opts.cwd;
  const file = join(base, ".opencodereview", "rule.json");
  const content = ruleTemplate();
  const existing = await readFile(file, "utf8").catch(() => undefined);
  if (existing !== undefined && opts.overwrite !== true) {
    try {
      return { path: file, created: false, content: parseJsonLoose(existing) };
    } catch {
      // A hand-edited file may no longer be JSON; say so instead of a parse error.
      throw new OcrError(
        "input",
        `${file} exists but is not valid JSON. Pass --overwrite to replace it.`,
      );
    }
  }
  await mkdir(dirname(file), { recursive: true });
  await writeFileAtomic(file, `${JSON.stringify(content, null, 2)}\n`);
  return { path: file, created: true, content };
}

/* -------------------------------------------------------------------------- */
/* Config                                                                     */
/* -------------------------------------------------------------------------- */

export function ocrConfigPath(home: string = homedir()): string {
  return join(home, ".opencodereview", "config.json");
}

const SECRET_RE =
  /(api[_-]?key|token|secret|passw(or)?d|credential|private[_-]?key|access[_-]?key|authorization|auth[_-]?header|auth[_-]?token|bearer|client[_-]?secret)/i;

/** Redact credential-shaped values from free-form stderr before it reaches chat. */
export function redactErrorText(text: string): string {
  return text
    .replace(
      /\b(sk-[A-Za-z0-9_-]{6,}|gh[pousr]_[A-Za-z0-9]{6,}|glpat-[A-Za-z0-9_-]{6,}|xox[abp]-[A-Za-z0-9-]{6,}|AKIA[0-9A-Z]{12,})/gu,
      "***redacted***",
    )
    .replace(
      /\b([A-Za-z0-9_.-]*(?:api[_-]?key|token|secret|password|credential|authorization)[A-Za-z0-9_.-]*)(\s*[:=]\s*)(["']?)([^\s"']{4,})\3/giu,
      (_match: string, key: string, sep: string, quote: string) =>
        `${key}${sep}${quote}***redacted***${quote}`,
    );
}

/** Recursively redact credential-looking keys before displaying config. */
export function redactSecrets(value: JsonValue): JsonValue {
  if (Array.isArray(value)) return value.map((item) => redactSecrets(item));
  if (typeof value === "object" && value !== null) {
    const out: Record<string, JsonValue> = {};
    for (const [key, item] of Object.entries(value)) {
      out[key] = SECRET_RE.test(key) ? "***redacted***" : redactSecrets(item);
    }
    return out;
  }
  return value;
}

export interface ConfigView {
  path: string;
  exists: boolean;
  config?: JsonValue;
  redacted?: JsonValue;
}

export async function readOcrConfig(configPath: string = ocrConfigPath()): Promise<ConfigView> {
  const text = await readFile(configPath, "utf8").catch(() => undefined);
  if (text === undefined) return { path: configPath, exists: false };
  const config = parseJsonLoose(text);
  return { path: configPath, exists: true, config, redacted: redactSecrets(config) };
}

export async function setOcrConfig(
  mctx: ModeContext,
  key: string,
  value: string,
): Promise<RunResult> {
  const result = await runOcr(mctx.host, buildConfigSetArgs(key, value), {
    cwd: mctx.cwd,
    signal: mctx.signal,
    timeoutMs: DEFAULT_QUICK_TIMEOUT_MS,
  });
  if (!result.ok) throw failureFromRun(result, `ocr config set ${key}`);
  return result;
}

export async function unsetOcrConfig(mctx: ModeContext, key: string): Promise<RunResult> {
  const result = await runOcr(mctx.host, buildConfigUnsetArgs(key), {
    cwd: mctx.cwd,
    signal: mctx.signal,
    timeoutMs: DEFAULT_QUICK_TIMEOUT_MS,
  });
  if (!result.ok) throw failureFromRun(result, `ocr config unset ${key}`);
  return result;
}

export interface LlmTestResult {
  ok: boolean;
  output: string;
  hint?: string;
}

export async function testLlm(mctx: ModeContext): Promise<LlmTestResult> {
  const result = await runOcr(mctx.host, buildLlmTestArgs(), {
    cwd: mctx.cwd,
    signal: mctx.signal,
    timeoutMs: 120_000,
  });
  const output = (result.stdout.trim() || result.stderr.trim()).trim();
  return {
    ok: result.ok,
    output: output || `(no output, exit ${String(result.code)})`,
    ...(result.ok
      ? {}
      : {
          hint: "Check provider/model/API key with /ocr-config set. The extension never rewrites ~/.opencodereview/config.json.",
        }),
  };
}

/* -------------------------------------------------------------------------- */
/* Viewer                                                                     */
/* -------------------------------------------------------------------------- */

export interface ViewerHandle {
  pid?: number;
  url?: string;
  logFile: string;
  command: string[];
  exited: boolean;
  output: string;
  /** True when a viewer already running on `addr` was returned instead of spawning. */
  reused: boolean;
}

export interface ViewerStopResult {
  stopped: boolean;
  pid?: number;
  url?: string;
  message: string;
}

/** The address `ocr viewer` binds by default; also the key a viewer is tracked under. */
export const DEFAULT_VIEWER_ADDR = "localhost:5483";

function delay(ms: number): Promise<void> {
  return new Promise((done) => setTimeout(done, ms));
}

function viewerStateKey(addr: string): string {
  return createHash("sha1").update(addr).digest("hex").slice(0, 16);
}

function viewerDir(): string {
  return join(tmpdir(), "pi-ocr-viewer");
}

function viewerStatePath(addr: string): string {
  return join(viewerDir(), `${viewerStateKey(addr)}.json`);
}

interface ViewerRecord {
  pid: number;
  addr: string;
  url?: string;
  logFile?: string;
  startedAt: number;
}

async function readViewerRecord(addr: string): Promise<ViewerRecord | undefined> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(viewerStatePath(addr), "utf8"));
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null) return undefined;
  const record = parsed as Partial<ViewerRecord>;
  if (typeof record.pid !== "number" || !Number.isInteger(record.pid) || record.pid <= 0) {
    return undefined;
  }
  return {
    pid: record.pid,
    addr,
    ...(typeof record.url === "string" &&
    (isLoopbackUrl(record.url) || addressMatches(record.url, addr))
      ? { url: record.url }
      : {}),
    ...(typeof record.logFile === "string" ? { logFile: record.logFile } : {}),
    startedAt: typeof record.startedAt === "number" ? record.startedAt : 0,
  };
}

async function writeViewerRecord(record: ViewerRecord): Promise<void> {
  const path = viewerStatePath(record.addr);
  // The record lives in a shared temp directory, so a symlink planted at `path` must not
  // redirect the write: create the directory 0700, write a fresh 0600 file under a
  // random name, then rename over `path` (rename replaces a symlink, never follows it).
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${String(process.pid)}.${randomUUID()}.tmp`;
  try {
    await writeFile(tmp, JSON.stringify(record), { encoding: "utf8", mode: 0o600, flag: "wx" });
    await rename(tmp, path);
  } catch (error) {
    await unlink(tmp).catch(() => undefined);
    throw error;
  }
}

async function clearViewerRecord(addr: string): Promise<void> {
  await unlink(viewerStatePath(addr)).catch(() => undefined);
}

/** A lock left by a crashed or already-exited starter must not block forever. */
async function isStaleViewerLock(path: string): Promise<boolean> {
  const info = await stat(path).catch(() => undefined);
  if (info === undefined) return true;
  // The holder writes its pid immediately after creating the file; an empty or
  // half-written lock is only stale once that window has clearly passed.
  if (Date.now() - info.mtimeMs > 60_000) return true;
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(path, "utf8"));
  } catch {
    return Date.now() - info.mtimeMs > 5_000;
  }
  const pid = (parsed as { pid?: unknown }).pid;
  return typeof pid !== "number" || !Number.isInteger(pid) || !isProcessAlive(pid);
}

/**
 * Serialize viewer starts for one address, across sessions. The record check alone
 * is check-then-spawn: two callers both see no record and both spawn, and the loser
 * can clobber the winner's record before exiting.
 */
async function withViewerLock<T>(addr: string, run: () => Promise<T>): Promise<T> {
  const dir = viewerDir();
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, `${viewerStateKey(addr)}.lock`);
  const deadline = Date.now() + 15_000;
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  while (handle === undefined) {
    try {
      handle = await open(path, "wx", 0o600);
      await handle.writeFile(JSON.stringify({ pid: process.pid, at: Date.now() }));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
        // We may hold a freshly created lock whose pid write failed; never leak it.
        if (handle !== undefined) await handle.close().catch(() => undefined);
        await unlink(path).catch(() => undefined);
        throw error;
      }
      if (await isStaleViewerLock(path)) {
        // Taking over by rename is atomic: of two waiters, only one succeeds.
        // Unlink-then-create let both delete each other's fresh lock and run.
        const taken = `${path}.stale-${randomUUID()}`;
        await rename(path, taken).catch(() => undefined);
        await unlink(taken).catch(() => undefined);
        continue;
      }
      if (Date.now() > deadline) {
        throw new OcrError(
          "timeout",
          `Timed out waiting for another viewer start on ${addr}.`,
          "Run `/ocr-viewer --stop` and retry.",
        );
      }
      await delay(100);
    }
  }
  try {
    return await run();
  } finally {
    await handle.close().catch(() => undefined);
    await unlink(path).catch(() => undefined);
  }
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM means the process is alive but owned by another user.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * A tracked pid is only trusted while it still looks like `ocr viewer`: pids are
 * recycled, and signalling a stranger would kill an unrelated process.
 */
async function isTrackedViewer(pid: number): Promise<boolean> {
  try {
    if (process.platform === "win32") {
      // Windows has no `ps`, but pids are recycled here too, so check the image name.
      const listed = await spawnCollect("tasklist", [
        "/FI",
        `PID eq ${String(pid)}`,
        "/FO",
        "CSV",
        "/NH",
      ]);
      return listed.code === 0 && /\b(node|ocr)[\w.]*\.exe/iu.test(listed.stdout);
    }
    const result = await spawnCollect("ps", ["-p", String(pid), "-o", "command="]);
    if (result.code !== 0) return false;
    const command = result.stdout.trim();
    // Substring matching trusted `some-viewer-wrapper ocr`; require the binary and
    // the `viewer` subcommand as separate argv tokens instead.
    const binary = basename(ocrBin()).replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
    return (
      new RegExp(`(^|[\\s/\\\\])${binary}(\\s|$)`, "u").test(command) &&
      /(^|\s)viewer(\s|$)/u.test(command)
    );
  } catch {
    return false;
  }
}

/** SIGTERM, then SIGKILL after 2s. Resolves true once the process is gone. */
async function stopProcess(pid: number): Promise<boolean> {
  if (!isProcessAlive(pid)) return true;
  // Not our viewer: leave it alone, but never claim it exited unless it did. Reporting
  // `true` here made an unverifiable pid look stopped, and the caller then dropped the
  // record while the process kept serving the port.
  if (!(await isTrackedViewer(pid))) return !isProcessAlive(pid);
  try {
    process.kill(pid, "SIGTERM");
  } catch {
    return !isProcessAlive(pid);
  }
  for (let i = 0; i < 20; i++) {
    await delay(100);
    if (!isProcessAlive(pid)) return true;
  }
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    /* exited between the check and the signal */
  }
  await delay(150);
  return !isProcessAlive(pid);
}

/** True when `url` points at this machine, the only place the viewer listens. */
function isLoopbackUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    return (
      parsed.hostname === "localhost" ||
      parsed.hostname === "127.0.0.1" ||
      parsed.hostname === "[::1]"
    );
  } catch {
    return false;
  }
}

/** True when the URL's host:port is exactly the address the caller asked for. */
function addressMatches(url: string, addr: string): boolean {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    const port = parsed.port.length > 0 ? parsed.port : parsed.protocol === "https:" ? "443" : "80";
    return `${parsed.hostname}:${port}`.toLowerCase() === addr.trim().toLowerCase();
  } catch {
    return false;
  }
}

async function viewerResponds(url: string, addr: string): Promise<boolean> {
  // A stored URL is trusted only on loopback, or when it is exactly the address
  // the caller configured (`--addr 0.0.0.0:5483`). Anything else was planted.
  if (!isLoopbackUrl(url) && !addressMatches(url, addr)) return false;
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(1500) });
    return response.status < 500;
  } catch {
    return false;
  }
}

/**
 * Start `ocr viewer` detached, reusing the viewer already bound to `addr`.
 *
 * `pi.exec` only returns when a process exits, so a long-running web server
 * must be spawned directly. Arguments are still a structured array; no shell
 * is involved.
 *
 * A detached server is never reaped by anything — not by pi exiting, not by
 * the ocr binary, which has no idle timeout. The child is therefore recorded
 * in a tmpdir state file keyed by `addr` so a later call reuses it instead of
 * leaking another one, and `stopViewer` can end it.
 */
export async function launchViewer(opts: {
  cwd: string;
  addr?: string;
  open?: "auto" | "always" | "never";
}): Promise<ViewerHandle> {
  const addr = opts.addr ?? DEFAULT_VIEWER_ADDR;
  return withViewerLock(addr, () => launchViewerUnlocked(opts, addr));
}

async function launchViewerUnlocked(
  opts: {
    cwd: string;
    addr?: string;
    open?: "auto" | "always" | "never";
  },
  addr: string,
): Promise<ViewerHandle> {
  const args = buildViewerArgs({
    ...(opts.addr !== undefined ? { addr: opts.addr } : {}),
    open: opts.open ?? "never",
  });
  const command = [ocrBin(), ...args];

  const previous = await readViewerRecord(addr);
  if (previous !== undefined) {
    // The url is scraped from the viewer's output; fall back to the address it
    // was started on instead of killing a healthy viewer that never printed it.
    const url = previous.url ?? `http://${addr}`;
    // A record is only trustworthy while its pid still looks like `ocr viewer`: a live
    // unrelated server on the same port must not be adopted and reported as ours.
    if (
      isProcessAlive(previous.pid) &&
      (await isTrackedViewer(previous.pid)) &&
      (await viewerResponds(url, addr))
    ) {
      return {
        pid: previous.pid,
        url,
        logFile: previous.logFile ?? "",
        command,
        exited: false,
        output: `Reusing the viewer already running on ${addr}.`,
        reused: true,
      };
    }
    // Dead pid, an unresponsive process, or an orphan still holding the port.
    // If the pid is alive but is not a tracked viewer, only refuse when the
    // address actually answers; an unrelated recycled pid must not block a start.
    if (!(await stopProcess(previous.pid))) {
      const candidate = previous.url ?? `http://${addr}`;
      if (await viewerResponds(candidate, addr)) {
        throw new OcrError(
          "exit",
          `Cannot start a viewer on ${addr}: pid ${String(previous.pid)} is alive but is not an \`ocr viewer\`.`,
          "Stop the process using that address, or pass a different `--addr`.",
        );
      }
    }
    await clearViewerRecord(addr);
  }

  // One log per address, truncated on each start, so logs cannot pile up in tmpdir.
  // 0700/0600: `viewerDir()` is shared temp space, and the log echoes the command line.
  await mkdir(viewerDir(), { recursive: true, mode: 0o700 });
  const logFile = join(viewerDir(), `${viewerStateKey(addr)}.log`);
  // O_NOFOLLOW: a symlink planted in the shared temp dir must not redirect the log,
  // and fchmod closes the window where an old 0644 file kept its mode.
  const fd = openSync(
    logFile,
    constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | (constants.O_NOFOLLOW ?? 0),
    0o600,
  );
  fchmodSync(fd, 0o600);
  let output = "";
  let exited = false;
  const child = spawn(ocrBin(), args, {
    cwd: opts.cwd,
    detached: true,
    stdio: ["ignore", fd, fd],
  });
  closeSync(fd);
  child.on("error", (error) => {
    exited = true;
    output = `Failed to start ${ocrBin()}: ${error.message}`;
  });
  child.on("exit", () => {
    exited = true;
  });
  child.unref();
  debugEvent({ tool: ocrBin(), op: "viewer", argv: command, cwd: opts.cwd, pid: child.pid });

  for (let i = 0; i < 20 && !exited; i++) {
    await delay(250);
    // Only adopt the log when it has content: assigning the empty read over `output`
    // erased the spawn error, so a failed start reported "(no output)".
    const log = await readFile(logFile, "utf8").catch(() => "");
    if (log.length > 0) output = log;
    if (/https?:\/\/\S+/.test(output)) break;
  }
  output = output || (await readFile(logFile, "utf8").catch(() => ""));
  const url = /https?:\/\/[^\s"'`]+/.exec(output)?.[0];
  if (!exited && child.pid !== undefined) {
    await writeViewerRecord({
      pid: child.pid,
      addr,
      ...(url !== undefined ? { url } : {}),
      logFile,
      startedAt: Date.now(),
    });
  }
  return {
    ...(child.pid !== undefined ? { pid: child.pid } : {}),
    ...(url !== undefined ? { url } : {}),
    logFile,
    command,
    exited,
    output: output.trim(),
    reused: false,
  };
}

/** Terminate the viewer tracked for `addr` and forget it. */
export async function stopViewer(opts: { addr?: string } = {}): Promise<ViewerStopResult> {
  const addr = opts.addr ?? DEFAULT_VIEWER_ADDR;
  const record = await readViewerRecord(addr);
  if (record === undefined) {
    return { stopped: false, message: `No viewer is tracked for ${addr}.` };
  }
  const stopped = await stopProcess(record.pid);
  if (stopped) await clearViewerRecord(addr);
  return {
    stopped,
    pid: record.pid,
    ...(record.url !== undefined ? { url: record.url } : {}),
    message: stopped
      ? `Stopped the viewer on ${addr} (pid ${String(record.pid)}).`
      : `Viewer pid ${String(record.pid)} did not exit after SIGKILL.`,
  };
}

/* -------------------------------------------------------------------------- */
/* Pull requests                                                              */
/* -------------------------------------------------------------------------- */

export type PrTool = "gh" | "glab";

export interface PrInfo {
  tool: PrTool;
  number: number;
  title: string;
  body: string;
  baseRef: string;
  headRef: string;
  url: string;
  repoSlug?: string;
}

export async function detectPrTool(
  host: ExecHost,
  cwd: string,
): Promise<{ tool?: PrTool; message?: string }> {
  for (const tool of ["gh", "glab"] as const) {
    try {
      const result = await host.exec(tool, ["--version"], {
        cwd,
        timeout: 5000,
        maxBuffer: 1024 * 1024,
      });
      if ((result.code ?? 0) === 0) return { tool };
    } catch {
      /* try the next tool */
    }
  }
  return {
    message: "Neither `gh` (GitHub CLI) nor `glab` (GitLab CLI) is installed or on PATH.",
  };
}

function parsePrJson(tool: PrTool, raw: string): Omit<PrInfo, "tool" | "repoSlug"> {
  const json = parseJsonLoose(raw);
  if (typeof json !== "object" || json === null || Array.isArray(json)) {
    throw new OcrError("parse", `${tool} returned an unexpected payload.`);
  }
  const record = json as Record<string, JsonValue>;
  const num = typeof record["number"] === "number" ? record["number"] : Number(record["iid"] ?? 0);
  const str = (key: string, fallback = ""): string =>
    typeof record[key] === "string" ? (record[key] as string) : fallback;
  return {
    number: Number.isFinite(num) ? num : 0,
    title: str("title"),
    body: str("body") || str("description"),
    baseRef: str("baseRefName") || str("target_branch"),
    headRef: str("headRefName") || str("source_branch"),
    url: str("url") || str("web_url"),
  };
}

const PR_REF_RE = /^(?:[A-Za-z0-9][A-Za-z0-9._/#:-]*|https?:\/\/[^\s]+)$/u;

/** `gh`/`glab` accept a PR number, a URL or `owner/repo#n`; nothing else is a ref. */
function assertPrRef(ref: string): string {
  const trimmed = ref.trim();
  if (trimmed.length === 0 || trimmed.startsWith("-") || !PR_REF_RE.test(trimmed)) {
    throw new OcrError(
      "input",
      `Invalid ref "${ref}". Use a pull-request number, a review URL or owner/repo#number.`,
    );
  }
  return trimmed;
}

/** Normalise a repository path from a URL or shorthand. */
function cleanSlug(value: string): string {
  return value.replace(/\.git$/u, "").replace(/^\/+|\/+$/gu, "");
}

/** The repository path a ref names explicitly; handles nested GitLab groups. */
function refSlug(ref: string): string | undefined {
  const github = /^https?:\/\/[^/]+\/([^?#]+?)\/(?:pull|pulls)\/[0-9]+/u.exec(ref);
  if (github !== null) return cleanSlug(github[1] as string);
  const gitlab = /^https?:\/\/[^/]+\/([^?#]+?)\/-\/(?:merge_requests|issues)\/[0-9]+/u.exec(ref);
  if (gitlab !== null) return cleanSlug(gitlab[1] as string);
  const shorthand = /^([A-Za-z0-9._/-]+)#[0-9]+$/u.exec(ref);
  return shorthand === null ? undefined : cleanSlug(shorthand[1] as string);
}

/** Every configured remote mapped to the `owner/repo` its URL names. */
/** Parse `owner/repo` (or nested `group/sub/repo`) from a git remote URL. */
function slugFromRemoteUrl(url: string): string | undefined {
  const web = /^[a-z+]+:\/\/[^/]+\/(.+)$/iu.exec(url);
  if (web !== null) return cleanSlug(web[1] as string);
  const scp = /^[^@\s]+@[^:\s]+:(.+)$/u.exec(url);
  return scp === null ? undefined : cleanSlug(scp[1] as string);
}

async function remoteSlugs(host: ExecHost, cwd: string): Promise<Map<string, string>> {
  const res = await host.exec("git", ["remote", "-v"], {
    cwd,
    timeout: 15_000,
    maxBuffer: 1024 * 1024,
  });
  const remotes = new Map<string, string>();
  if ((res.code ?? 0) !== 0) return remotes;
  for (const line of res.stdout.split("\n")) {
    const entry = /^(\S+)\s+(\S+)\s+\(fetch\)$/u.exec(line.trim());
    if (entry === null) continue;
    const slug = slugFromRemoteUrl(entry[2] as string);
    if (slug !== undefined) remotes.set(entry[1] as string, slug);
  }
  return remotes;
}

/**
 * A ref becomes `gh`/`glab` argv, and the fetched PR number is always resolved against
 * this checkout's remotes. A ref naming an unrelated repository would review one
 * repository's PR and post the result to another, so reject it up front. Fork
 * checkouts are fine: the PR may live on any configured remote, not only `origin`.
 */
async function checkedPrRef(host: ExecHost, cwd: string, ref: string): Promise<string> {
  const target = assertPrRef(ref);
  const slug = refSlug(target);
  if (slug === undefined) return target;
  const remotes = await remoteSlugs(host, cwd);
  const local = [...remotes.values()];
  if (local.length > 0 && !local.some((name) => name.toLowerCase() === slug.toLowerCase())) {
    throw new OcrError(
      "input",
      `Ref "${ref}" names ${slug}, but this checkout tracks ${local.join(", ")}. Review it from a checkout of ${slug}.`,
    );
  }
  return target;
}

/** Retry a read-only PR lookup once on a transient network/5xx failure. */
function isTransientPrFailure(text: string): boolean {
  return /(?:\b5\d\d\b|timed? out|ETIMEDOUT|ECONNRESET|EAI_AGAIN|could not resolve host|connection reset|network is unreachable)/iu.test(
    text,
  );
}

export async function viewPr(
  host: ExecHost,
  cwd: string,
  ref: string,
  tool?: PrTool,
): Promise<PrInfo> {
  ref = await checkedPrRef(host, cwd, ref);
  const detected = tool !== undefined ? { tool } : await detectPrTool(host, cwd);
  if (detected.tool === undefined)
    throw new OcrError("unsupported", detected.message ?? "No PR tool available.");
  const chosen = detected.tool;
  const args =
    chosen === "gh"
      ? ["pr", "view", ref, "--json", "number,title,body,baseRefName,headRefName,url"]
      : ["mr", "view", ref, "--output", "json"];
  const runView = (): Promise<ExecResultLike> =>
    host.exec(chosen, args, {
      cwd,
      timeout: 60_000,
      maxBuffer: 8 * 1024 * 1024,
    });
  let result = await runView();
  // A read-only lookup is safe to retry once; a write is never retried blindly.
  if ((result.code ?? 0) !== 0 && isTransientPrFailure(`${result.stderr}${result.stdout}`)) {
    await delay(250);
    result = await runView();
  }
  if ((result.code ?? 0) !== 0) {
    throw new OcrError(
      "exit",
      `${chosen} could not resolve "${ref}": ${redactErrorText((result.stderr || result.stdout).trim())}`,
      "Pass a PR/MR number or URL, and make sure the CLI is authenticated.",
    );
  }
  debugEvent({
    tool: chosen,
    argv: [chosen, ...args],
    cwd,
    code: result.code,
    truncated: result.truncated === true,
  });
  const parsed = parsePrJson(chosen, result.stdout);
  let repoSlug: string | undefined;
  if (chosen === "gh") {
    const repo = await host.exec("gh", ["repo", "view", "--json", "nameWithOwner"], {
      cwd,
      timeout: 30_000,
      maxBuffer: 1024 * 1024,
    });
    if ((repo.code ?? 0) === 0) {
      const value = parseJsonLoose(repo.stdout);
      if (typeof value === "object" && value !== null && !Array.isArray(value)) {
        const slug = (value as Record<string, JsonValue>)["nameWithOwner"];
        if (typeof slug === "string") repoSlug = slug;
      }
    }
  } else {
    // GitLab has no nameWithOwner JSON here; the MR web URL carries the full
    // (possibly nested) path, including forks.
    const match = /^https?:\/\/[^/]+\/(.+?)\/-\//u.exec(parsed.url);
    if (match !== null) repoSlug = cleanSlug(match[1] as string);
  }
  return { tool: chosen, ...parsed, ...(repoSlug !== undefined ? { repoSlug } : {}) };
}

/** Fetch the PR head into a local ref so ocr can diff base…head. */
export async function preparePrRefs(
  host: ExecHost,
  cwd: string,
  pr: PrInfo,
): Promise<{ from: string; to: string; command: string[] }> {
  const localRef = `refs/ocr/${pr.tool}-${String(pr.number)}`;
  const source =
    pr.tool === "gh"
      ? `+refs/pull/${String(pr.number)}/head:${localRef}`
      : `+refs/merge-requests/${String(pr.number)}/head:${localRef}`;
  // Fetch from the remote that actually hosts the PR (fork checkouts keep it on
  // `upstream`), falling back to `origin` when no remote matches the slug.
  const remotes = await remoteSlugs(host, cwd);
  let remote = "origin";
  if (pr.repoSlug !== undefined) {
    for (const [name, slug] of remotes) {
      if (slug.toLowerCase() === pr.repoSlug.toLowerCase()) {
        remote = name;
        break;
      }
    }
  }
  const fetchArgs = ["fetch", "--no-tags", remote, source];
  const fetched = await host.exec("git", fetchArgs, {
    cwd,
    timeout: 120_000,
    maxBuffer: 8 * 1024 * 1024,
  });
  const args = ["git", ...fetchArgs];
  if ((fetched.code ?? 0) !== 0) {
    throw new OcrError(
      "exit",
      `Could not fetch ${pr.tool === "gh" ? "PR" : "MR"} #${String(pr.number)}: ${redactErrorText((fetched.stderr || fetched.stdout).trim())}`,
      `Check the remote (tried \`${remote}\`) and your network access.`,
    );
  }
  const prefixed = [...remotes.keys()].some((name) => pr.baseRef.startsWith(`${name}/`));
  let from = prefixed ? pr.baseRef : `${remote}/${pr.baseRef}`;
  const verified = await host.exec("git", ["rev-parse", "--verify", "--quiet", from], {
    cwd,
    timeout: 30_000,
    maxBuffer: 1024 * 1024,
  });
  if ((verified.code ?? 0) !== 0) from = pr.baseRef;
  return { from, to: localRef, command: args };
}

export function formatPrReviewBody(findings: readonly Finding[], summary?: ReviewSummary): string {
  const lines: string[] = ["## Open Code Review findings", ""];
  if (summary !== undefined) {
    lines.push(
      `Reviewed ${String(summary.filesReviewed)} file(s) · ${String(findings.length)} finding(s)${summary.elapsed ? ` · ${summary.elapsed}` : ""}`,
      "",
    );
  }
  if (findings.length === 0) {
    lines.push("No findings matched the confidence filter. ✅");
    return lines.join("\n");
  }
  for (const finding of sortFindings(findings)) {
    lines.push(
      `### \`${finding.path}:${String(finding.startLine)}\` — ${finding.severity}${finding.category ? ` (${finding.category})` : ""}`,
      "",
      finding.content,
      "",
    );
    if (finding.suggestionCode !== undefined) {
      lines.push("```suggestion", finding.suggestionCode, "```", "");
    }
  }
  return lines.join("\n");
}

export interface InlineComment {
  path: string;
  line: number;
  side: "RIGHT";
  /** Present only for a multi-line suggestion; GitHub replaces start_line..line. */
  start_line?: number;
  start_side?: "RIGHT";
  body: string;
}

export function toInlineComments(findings: readonly Finding[]): InlineComment[] {
  return sortFindings(findings)
    .filter((f) => f.startLine > 0)
    .map((f) => {
      const line = f.endLine > 0 ? f.endLine : f.startLine;
      const body =
        `**${f.severity}${f.category ? ` · ${f.category}` : ""}** — ${f.content}` +
        (f.suggestionCode !== undefined ? `\n\n\`\`\`suggestion\n${f.suggestionCode}\n\`\`\`` : "");
      // A suggestion attached to one `line` replaces only that line. Multi-line
      // suggestions need the range, or "Commit suggestion" corrupts the file.
      if (f.endLine > f.startLine) {
        return {
          path: f.path,
          line,
          side: "RIGHT",
          start_line: f.startLine,
          start_side: "RIGHT",
          body,
        };
      }
      return { path: f.path, line, side: "RIGHT", body };
    });
}

export interface PostResult {
  posted: boolean;
  message: string;
  /** True when posting was attempted and failed, as opposed to declined or unnecessary. */
  failed?: boolean;
}

/**
 * Post findings as a PR review. `confirm` must resolve true before anything is
 * sent; the caller wires it to `ctx.ui.confirm`.
 */
export async function postPrReview(
  host: ExecHost,
  cwd: string,
  pr: PrInfo,
  findings: readonly Finding[],
  confirm: () => Promise<boolean>,
): Promise<PostResult> {
  if (findings.length === 0) return { posted: false, message: "Nothing to post (no findings)." };
  const approved = await confirm();
  if (!approved) return { posted: false, message: "Posting cancelled." };

  if (pr.tool === "glab") {
    const body = formatPrReviewBody(findings);
    const result = await host.exec("glab", ["mr", "note", String(pr.number), "--message", body], {
      cwd,
      timeout: 60_000,
      maxBuffer: 8 * 1024 * 1024,
    });
    const ok = (result.code ?? 0) === 0;
    return {
      posted: ok,
      message: ok
        ? `Posted a note with ${String(findings.length)} finding(s) to MR !${String(pr.number)}.`
        : `glab failed: ${redactErrorText((result.stderr || result.stdout).trim())}`,
      ...(ok ? {} : { failed: true }),
    };
  }

  if (pr.repoSlug === undefined) {
    return {
      posted: false,
      message: "Could not determine owner/repo (gh repo view failed).",
      failed: true,
    };
  }
  const { repoSlug, number } = pr;
  const body = formatPrReviewBody(findings);
  const comments = toInlineComments(findings);
  const submit = (inline: boolean): Promise<ExecResultLike> =>
    submitReview(
      host,
      cwd,
      { repoSlug, number },
      {
        event: "COMMENT",
        body,
        comments: inline ? comments : [],
      },
    );

  const first = await submit(true);
  if (first.code === 0) {
    return {
      posted: true,
      message: `Posted a review with ${String(findings.length)} inline comment(s) to PR #${String(pr.number)}.`,
    };
  }
  const reason = redactErrorText((first.stderr || first.stdout).trim());
  // GitHub rejects the whole review (422) when one comment sits outside the diff,
  // which loses every finding. Retry body-only so the review still lands.
  if (comments.length === 0 || !/422|not part of the diff|Validation Failed/iu.test(reason)) {
    return { posted: false, message: `gh api failed: ${reason}`, failed: true };
  }
  const second = await submit(false);
  if (second.code === 0) {
    return {
      posted: true,
      message: `Posted ${String(findings.length)} finding(s) as a review body on PR #${String(pr.number)} (inline comments were rejected).`,
    };
  }
  return {
    posted: false,
    message: `gh api failed: ${redactErrorText((second.stderr || second.stdout).trim())}`,
    failed: true,
  };
}

/** POST one review payload through a private temp file, then delete it. */
async function submitReview(
  host: ExecHost,
  cwd: string,
  pr: { repoSlug: string; number: number },
  payload: { event: string; body: string; comments: unknown[] },
): Promise<ExecResultLike> {
  // The payload embeds source snippets: keep it private and delete it again.
  const tmp = join(tmpdir(), `pi-ocr-pr-${randomUUID()}.json`);
  await writeFile(tmp, JSON.stringify(payload), { encoding: "utf8", mode: 0o600 });
  try {
    return await host.exec(
      "gh",
      [
        "api",
        "--method",
        "POST",
        `repos/${pr.repoSlug}/pulls/${String(pr.number)}/reviews`,
        "--input",
        tmp,
      ],
      { cwd, timeout: 60_000, maxBuffer: 8 * 1024 * 1024 },
    );
  } finally {
    await unlink(tmp).catch(() => undefined);
  }
}
