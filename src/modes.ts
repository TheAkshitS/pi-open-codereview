/**
 * High-level ocr workflows: review, scan, delegate, fix, loop, rules, config,
 * viewer and pull-request integration.
 *
 * The deterministic parts (file discovery, rule resolution, diff collection,
 * edit application) live here so they can be unit tested without an LLM.
 */

import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { closeSync, openSync } from "node:fs";
import { mkdir, readFile, stat, unlink, writeFile } from "node:fs/promises";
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

/** Status sink for ocr's stderr stream; undefined when progress is off or unsupported. */
function progressSinkFor(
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
  const trimmed = text.trim();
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
  const tracked = await runGit(mctx, ["diff", "--no-color", "HEAD", "--", ...paths]);
  const untracked = await runGit(mctx, [
    "ls-files",
    "--others",
    "--exclude-standard",
    "--",
    ...paths,
  ]);
  let diff = tracked.stdout;
  for (const file of untracked.stdout
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)) {
    try {
      const path = join(cwd, file);
      if ((await stat(path)).size > MAX_DELEGATE_DIFF_BYTES) continue;
      const content = await readFile(path, "utf8");
      diff += `\ndiff --git a/${file} b/${file}\nnew file mode 100644\n--- /dev/null\n+++ b/${file}\n`;
      diff += content
        .split("\n")
        .map((line) => `+${line}`)
        .join("\n");
      diff += "\n";
    } catch {
      /* unreadable untracked file (binary or permissions): skip */
    }
  }
  return limitDiff({ ...tracked, stdout: diff }, tracked.args);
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
    return {
      ok: (result.code ?? 0) === 0,
      code: result.code ?? 0,
      stdout: result.stdout ?? "",
      stderr: result.stderr ?? "",
      args: [...args],
      truncated: result.truncated === true,
      killed: result.killed === true,
      durationMs: Date.now() - started,
    };
  } catch (error) {
    throw new OcrError(
      "missing-git",
      `git is required for delegation mode: ${error instanceof Error ? error.message : String(error)}`,
      "Install git >= 2.41.",
    );
  }
}

/** Resolve deterministic context for delegation mode (no LLM calls). */
export async function buildDelegatePacket(
  mctx: ModeContext,
  params: DelegateParams,
): Promise<DelegatePacket> {
  mctx.onProgress?.("ocr delegate: discovering reviewable files…");
  const previewRun = await runOcr(mctx.host, buildDelegatePreviewArgs(params), {
    cwd: mctx.cwd,
    signal: mctx.signal,
    timeoutMs: DEFAULT_QUICK_TIMEOUT_MS,
  });
  if (!previewRun.ok) throw failureFromRun(previewRun, "ocr delegate preview");
  const preview = parsePreview(parseJsonLoose(previewRun.stdout));

  const paths = preview.files.map((f) => f.path);
  mctx.onProgress?.(`ocr delegate: resolving rules for ${String(paths.length)} file(s)…`);
  const { groups, commands } = await fetchRuleGroups(mctx, paths, params);
  const rules = mergeRuleGroups(groups);

  mctx.onProgress?.("collecting diff for the active model…");
  const diff = await gatherDiff(mctx, params, paths);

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

export interface FixReport {
  applied: FixOutcome[];
  skipped: FixOutcome[];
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
    const near = matches.find((m) => Math.abs(lineAt(content, m) - startLine) <= 2);
    if (near !== undefined) return { index: near, length: candidate.length };
  }
  return undefined;
}

/** Apply findings that carry both `existing_code` and `suggestion_code`. */
export async function applyFixes(
  mctx: { cwd: string },
  findings: readonly Finding[],
  opts: { confidence?: ConfidenceFilter; dryRun?: boolean } = {},
): Promise<FixReport> {
  const confidence = opts.confidence ?? "high";
  const dryRun = opts.dryRun === true;
  const all = sortFindings(findings);
  const selected = filterFindings(all, confidence);
  const applied: FixOutcome[] = [];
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

  for (const [rel, fileFindings] of byFile) {
    const abs = workspacePath(mctx.cwd, rel);
    if (abs === undefined) {
      for (const finding of fileFindings) {
        skipped.push({ finding, status: "skipped", reason: "path escapes the workspace" });
      }
      continue;
    }
    if (fileFindings.every((f) => f.suggestionCode === undefined || f.existingCode === undefined)) {
      for (const finding of fileFindings) {
        skipped.push({
          finding,
          status: "skipped",
          reason: "no existing_code/suggestion_code (not auto-fixable)",
        });
      }
      continue;
    }

    let content: string;
    try {
      content = await readFile(abs, "utf8");
    } catch {
      for (const finding of fileFindings) {
        skipped.push({ finding, status: "skipped", reason: "file not readable" });
      }
      continue;
    }

    let changed = false;
    for (const finding of fileFindings) {
      if (finding.suggestionCode === undefined || finding.existingCode === undefined) {
        skipped.push({ finding, status: "skipped", reason: "no proposed replacement" });
        continue;
      }
      const located = locateBlock(content, finding.existingCode, finding.startLine);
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
        finding.suggestionCode +
        content.slice(located.index + located.length);
      applied.push({ finding, status: "applied" });
      changed = true;
    }

    if (changed) {
      changedFiles.push(rel);
      if (!dryRun) await writeFile(abs, content, "utf8");
    }
  }

  return { applied, skipped, files: changedFiles, dryRun };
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
  const confidence: ConfidenceFilter = params.includeLowConfidence === true ? "all" : "high";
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
    const report = await applyFixes(mctx, current, { confidence });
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
    return { path: file, created: false, content: parseJsonLoose(existing) };
  }
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, `${JSON.stringify(content, null, 2)}\n`, "utf8");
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

function viewerStatePath(addr: string): string {
  const key = createHash("sha1").update(addr).digest("hex").slice(0, 16);
  return join(tmpdir(), "pi-ocr-viewer", `${key}.json`);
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
    ...(typeof record.url === "string" ? { url: record.url } : {}),
    ...(typeof record.logFile === "string" ? { logFile: record.logFile } : {}),
    startedAt: typeof record.startedAt === "number" ? record.startedAt : 0,
  };
}

async function writeViewerRecord(record: ViewerRecord): Promise<void> {
  const path = viewerStatePath(record.addr);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(record), "utf8");
}

async function clearViewerRecord(addr: string): Promise<void> {
  await unlink(viewerStatePath(addr)).catch(() => undefined);
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * A tracked pid is only trusted while it still looks like `ocr viewer`: pids are
 * recycled, and signalling a stranger would kill an unrelated process.
 */
async function isTrackedViewer(pid: number): Promise<boolean> {
  if (process.platform === "win32") return true;
  try {
    const result = await spawnCollect("ps", ["-p", String(pid), "-o", "command="]);
    if (result.code !== 0) return false;
    const command = result.stdout.trim();
    return command.includes("viewer") && command.includes(basename(ocrBin()));
  } catch {
    return false;
  }
}

/** SIGTERM, then SIGKILL after 2s. Resolves true once the process is gone. */
async function stopProcess(pid: number): Promise<boolean> {
  if (!isProcessAlive(pid)) return true;
  if (!(await isTrackedViewer(pid))) return true;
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

async function viewerResponds(url: string): Promise<boolean> {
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
    if (isProcessAlive(previous.pid) && (await viewerResponds(url))) {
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
    await stopProcess(previous.pid);
    await clearViewerRecord(addr);
  }

  const logFile = join(tmpdir(), `pi-ocr-viewer-${String(Date.now())}.log`);
  const fd = openSync(logFile, "a");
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

  for (let i = 0; i < 20 && !exited; i++) {
    await delay(250);
    output = await readFile(logFile, "utf8").catch(() => "");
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

export async function viewPr(
  host: ExecHost,
  cwd: string,
  ref: string,
  tool?: PrTool,
): Promise<PrInfo> {
  const detected = tool !== undefined ? { tool } : await detectPrTool(host, cwd);
  if (detected.tool === undefined)
    throw new OcrError("unsupported", detected.message ?? "No PR tool available.");
  const chosen = detected.tool;
  const args =
    chosen === "gh"
      ? ["pr", "view", ref, "--json", "number,title,body,baseRefName,headRefName,url"]
      : ["mr", "view", ref, "--output", "json"];
  const result = await host.exec(chosen, args, {
    cwd,
    timeout: 60_000,
    maxBuffer: 8 * 1024 * 1024,
  });
  if ((result.code ?? 0) !== 0) {
    throw new OcrError(
      "exit",
      `${chosen} could not resolve "${ref}": ${(result.stderr || result.stdout).trim()}`,
      "Pass a PR/MR number or URL, and make sure the CLI is authenticated.",
    );
  }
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
  const fetchArgs = ["fetch", "--no-tags", "origin", source];
  const fetched = await host.exec("git", fetchArgs, {
    cwd,
    timeout: 120_000,
    maxBuffer: 8 * 1024 * 1024,
  });
  const args = ["git", ...fetchArgs];
  if ((fetched.code ?? 0) !== 0) {
    throw new OcrError(
      "exit",
      `Could not fetch ${pr.tool === "gh" ? "PR" : "MR"} #${String(pr.number)}: ${(fetched.stderr || fetched.stdout).trim()}`,
      "Check the remote name (expected `origin`) and your network access.",
    );
  }
  let from = pr.baseRef.startsWith("origin/") ? pr.baseRef : `origin/${pr.baseRef}`;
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

export function toInlineComments(
  findings: readonly Finding[],
): { path: string; line: number; side: "RIGHT"; body: string }[] {
  return sortFindings(findings)
    .filter((f) => f.startLine > 0)
    .map((f) => ({
      path: f.path,
      line: f.endLine > 0 ? f.endLine : f.startLine,
      side: "RIGHT" as const,
      body:
        `**${f.severity}${f.category ? ` · ${f.category}` : ""}** — ${f.content}` +
        (f.suggestionCode !== undefined ? `\n\n\`\`\`suggestion\n${f.suggestionCode}\n\`\`\`` : ""),
    }));
}

export interface PostResult {
  posted: boolean;
  message: string;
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
        : `glab failed: ${(result.stderr || result.stdout).trim()}`,
    };
  }

  if (pr.repoSlug === undefined) {
    return { posted: false, message: "Could not determine owner/repo (gh repo view failed)." };
  }
  const body = formatPrReviewBody(findings);
  const payload = {
    event: "COMMENT",
    body,
    comments: toInlineComments(findings),
  };
  // The payload embeds source snippets: keep it private and delete it again.
  const tmp = join(tmpdir(), `pi-ocr-pr-${randomUUID()}.json`);
  await writeFile(tmp, JSON.stringify(payload), { encoding: "utf8", mode: 0o600 });
  const result = await (async () => {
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
  })();
  const ok = (result.code ?? 0) === 0;
  return {
    posted: ok,
    message: ok
      ? `Posted a review with ${String(findings.length)} inline comment(s) to PR #${String(pr.number)}.`
      : `gh api failed: ${(result.stderr || result.stdout).trim()}`,
  };
}
