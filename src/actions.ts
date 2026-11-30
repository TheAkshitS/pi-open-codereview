/**
 * Actions shared by tools and slash commands. Each action returns ready-to-show
 * text plus machine-readable details; no pi registration happens here.
 */

import { stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  DEFAULT_QUICK_TIMEOUT_MS,
  INSTALL_PACKAGE,
  assertSafePath,
  buildAuthLoginArgs,
  buildAuthStatusArgs,
  buildLlmModelsArgs,
  buildLlmProvidersArgs,
  buildSessionListArgs,
  buildViewerArgs,
  filterFindings,
  ocrBin,
  parseJsonLoose,
  probeGit,
  probeOcr,
  runOcr,
  type DelegateParams,
  type ReviewParams,
  type ScanParams,
} from "./cli.ts";
import {
  applyFixes,
  buildDelegatePacket,
  checkRules,
  detectPrTool,
  failureFromRun,
  formatPrReviewBody,
  launchViewer,
  ocrConfigPath,
  performReview,
  performReviewPreview,
  performScan,
  performScanPreview,
  postPrReview,
  preparePrRefs,
  readOcrConfig,
  redactErrorText,
  renderDelegatePrompt,
  runLoopMode,
  scaffoldRuleFile,
  setOcrConfig,
  stopViewer,
  testLlm,
  unsetOcrConfig,
  viewPr,
  type LoopParams,
  type ModeContext,
  type ViewerHandle,
} from "./modes.ts";
import { formatFixReport, presentFindings, summarizeReview, truncate, type UiHost } from "./ui.ts";
import { sarifJson, toMarkdown } from "./report.ts";
import {
  OcrError,
  type ConfidenceFilter,
  type ExecHost,
  type Finding,
  type JsonValue,
  type ParsedPreview,
  type ReviewSummary,
  type StreamOptions,
} from "./types.ts";

export interface ActionResult {
  text: string;
  details: Record<string, unknown>;
  isError: boolean;
}

export interface ActionContext extends ModeContext {
  ui?: UiHost;
}

/**
 * Forward the action's abort signal to helpers that take a bare host. Without
 * this, `gh pr view` / `git fetch` ignore a cancelled `/ocr-pr`.
 */
function abortableHost(mctx: ActionContext): ExecHost {
  const signal = mctx.signal;
  const host: ExecHost = {
    exec: (command, args, options) =>
      mctx.host.exec(command, args, { ...options, ...(signal !== undefined ? { signal } : {}) }),
  };
  const stream = mctx.host.stream;
  if (stream !== undefined) {
    host.stream = (command: string, args: string[], options?: StreamOptions) =>
      stream(command, args, { ...options, ...(signal !== undefined ? { signal } : {}) });
  }
  return host;
}

function actionError(error: unknown): ActionResult {
  if (error instanceof OcrError) {
    const hint = error.hint !== undefined ? `\n\n${redactErrorText(error.hint)}` : "";
    return {
      text: `**${titleFor(error.kind)}**: ${redactErrorText(error.message)}${hint}`,
      details: {
        kind: error.kind,
        ...(error.hint !== undefined ? { hint: redactErrorText(error.hint) } : {}),
      },
      isError: true,
    };
  }
  const message = error instanceof Error ? error.message : String(error);
  return { text: `**ocr failed**: ${redactErrorText(message)}`, details: {}, isError: true };
}

function titleFor(kind: OcrError["kind"]): string {
  switch (kind) {
    case "missing-binary":
      return "ocr is not installed";
    case "missing-git":
      return "git is not available";
    case "timeout":
      return "ocr was interrupted";
    case "cancelled":
      return "ocr was cancelled";
    case "parse":
      return "Could not read ocr output";
    case "input":
      return "Invalid arguments";
    case "unsupported":
      return "Unsupported";
    default:
      return "ocr failed";
  }
}

function scopeLabel(params: ReviewParams | ScanParams): string {
  if ("path" in params && params.path !== undefined) return `scan ${params.path}`;
  if ("commit" in params && params.commit !== undefined) return `commit ${params.commit}`;
  if ("from" in params && params.from !== undefined)
    return `${params.from}...${("to" in params && params.to) || "HEAD"}`;
  return "workspace";
}

/** Cost fields shown in every summary, when the operation knows them. */
function costOptions(params: { maxTokensBudget?: number; model?: string }): {
  budget?: number;
  model?: string;
} {
  return {
    ...(params.maxTokensBudget !== undefined ? { budget: params.maxTokensBudget } : {}),
    ...(params.model !== undefined ? { model: params.model } : {}),
  };
}

interface ExportResult {
  written: { path: string; format: "sarif" | "markdown" }[];
  warnings: string[];
}

/** Write optional reports; a failed export warns, it never discards the review. */
async function writeReports(
  params: { sarif?: string; saveMd?: string },
  findings: readonly Finding[],
  opts: {
    title: string;
    scope?: string;
    summary?: ReviewSummary;
    confidence?: ConfidenceFilter;
    repo?: string;
  },
): Promise<ExportResult> {
  const written: ExportResult["written"] = [];
  const warnings: string[] = [];
  if (params.sarif !== undefined) {
    try {
      const path = assertSafePath("--sarif", params.sarif);
      await writeFile(path, sarifJson(findings), { encoding: "utf8", mode: 0o600 });
      written.push({ path, format: "sarif" });
    } catch (error) {
      warnings.push(
        `Could not write SARIF to ${params.sarif}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  if (params.saveMd !== undefined) {
    try {
      const path = assertSafePath("--save-md", params.saveMd);
      await writeFile(
        path,
        toMarkdown(findings, {
          title: opts.title,
          ...(opts.scope !== undefined ? { scope: opts.scope } : {}),
          ...(opts.summary !== undefined ? { summary: opts.summary } : {}),
          ...(opts.confidence !== undefined ? { confidence: opts.confidence } : {}),
          ...(opts.repo !== undefined ? { repo: opts.repo } : {}),
        }),
        { encoding: "utf8", mode: 0o600 },
      );
      written.push({ path, format: "markdown" });
    } catch (error) {
      warnings.push(
        `Could not write Markdown to ${params.saveMd}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  return { written, warnings };
}

export function previewText(preview: ParsedPreview, fallbackMode = "workspace"): string {
  const reviewable = preview.files.filter((file) => file.willReview !== false);
  const lines = [
    `## OCR preview — ${String(preview.reviewableCount)} reviewable file(s)`,
    "",
    `Mode: ${preview.mode ?? fallbackMode}${preview.repository ? ` · ${preview.repository}` : ""}`,
    `Files: ${String(preview.totalFiles)} · excluded: ${String(preview.excludedCount)} · +${String(preview.totalInsertions)}/−${String(preview.totalDeletions)}`,
    "",
  ];
  for (const file of reviewable.slice(0, 40)) {
    lines.push(
      `- \`${file.path}\` (${file.status}, +${String(file.insertions)}/−${String(file.deletions)})`,
    );
  }
  if (reviewable.length > 40) lines.push(`- …and ${String(reviewable.length - 40)} more`);
  return lines.join("\n");
}

export interface ReviewActionParams extends ReviewParams {
  confidence?: ConfidenceFilter;
  interactive?: boolean;
}

export async function reviewAction(
  mctx: ActionContext,
  params: ReviewActionParams,
): Promise<ActionResult> {
  const confidence = params.confidence ?? "high";
  try {
    if (params.preview === true) {
      if (params.sarif !== undefined || params.saveMd !== undefined) {
        return actionError(
          new OcrError(
            "input",
            "--preview has no findings to export. Remove --sarif/--save-md, or run the review.",
          ),
        );
      }
      const preview = await performReviewPreview(mctx, params);
      return {
        text: previewText(preview.preview, scopeLabel(params)),
        details: { command: preview.command, preview: preview.preview },
        isError: false,
      };
    }
    const outcome = await performReview(mctx, params, { confidence });
    let text = summarizeReview(outcome, {
      scope: scopeLabel(params),
      confidence,
      ...costOptions(params),
    });
    if (mctx.ui !== undefined && params.interactive === true && outcome.findings.length > 0) {
      await presentFindings(mctx.ui, outcome.findings, {
        cwd: mctx.cwd,
        title: "OCR review findings",
      });
      text += "\n\n_Interactive navigator closed._";
    }
    const exported = await writeReports(params, outcome.findings, {
      title: "Open Code Review",
      scope: scopeLabel(params),
      ...(outcome.parsed.summary !== undefined ? { summary: outcome.parsed.summary } : {}),
      confidence,
      ...(params.repo !== undefined ? { repo: params.repo } : {}),
    });
    if (exported.written.length > 0) {
      text += `\n\nReport(s): ${exported.written
        .map((item) => `\`${item.path}\` (${item.format})`)
        .join(", ")}`;
    }
    for (const warning of exported.warnings) text += `\n\n> ⚠ ${warning}`;
    return {
      text,
      details: {
        findings: outcome.findings,
        allFindings: outcome.allFindings,
        sessionId: outcome.sessionId,
        command: outcome.command,
        status: outcome.parsed.status,
        outputFile: outcome.outputFile,
        elapsedMs: outcome.elapsedMs,
        reports: exported.written,
        ...(exported.warnings.length > 0 ? { exportWarnings: exported.warnings } : {}),
      },
      isError: outcome.failed,
    };
  } catch (error) {
    return actionError(error);
  }
}

export interface ScanActionParams extends ScanParams {
  confidence?: ConfidenceFilter;
  interactive?: boolean;
}

export async function scanAction(
  mctx: ActionContext,
  params: ScanActionParams,
): Promise<ActionResult> {
  const confidence = params.confidence ?? "high";
  try {
    if (params.preview === true) {
      if (params.sarif !== undefined || params.saveMd !== undefined) {
        return actionError(
          new OcrError(
            "input",
            "--preview has no findings to export. Remove --sarif/--save-md, or run the scan.",
          ),
        );
      }
      const preview = await performScanPreview(mctx, { ...params, preview: true });
      return {
        text: previewText(
          preview.preview,
          params.path !== undefined ? `scan ${params.path}` : "scan",
        ),
        details: { command: preview.command, preview: preview.preview },
        isError: false,
      };
    }
    const outcome = await performScan(mctx, params, { confidence });
    let text = summarizeReview(outcome, {
      label: "OCR scan",
      scope: scopeLabel(params),
      confidence,
      ...costOptions(params),
    });
    if (mctx.ui !== undefined && params.interactive === true && outcome.findings.length > 0) {
      await presentFindings(mctx.ui, outcome.findings, {
        cwd: mctx.cwd,
        title: "OCR scan findings",
      });
      text += "\n\n_Interactive navigator closed._";
    }
    const exported = await writeReports(params, outcome.findings, {
      title: "Open Code Review — scan",
      scope: scopeLabel(params),
      ...(outcome.parsed.summary !== undefined ? { summary: outcome.parsed.summary } : {}),
      confidence,
      ...(params.repo !== undefined ? { repo: params.repo } : {}),
    });
    if (exported.written.length > 0) {
      text += `\n\nReport(s): ${exported.written
        .map((item) => `\`${item.path}\` (${item.format})`)
        .join(", ")}`;
    }
    for (const warning of exported.warnings) text += `\n\n> ⚠ ${warning}`;
    return {
      text,
      details: {
        findings: outcome.findings,
        allFindings: outcome.allFindings,
        sessionId: outcome.sessionId,
        command: outcome.command,
        status: outcome.parsed.status,
        outputFile: outcome.outputFile,
        elapsedMs: outcome.elapsedMs,
        reports: exported.written,
        ...(exported.warnings.length > 0 ? { exportWarnings: exported.warnings } : {}),
      },
      isError: outcome.failed,
    };
  } catch (error) {
    return actionError(error);
  }
}

export interface DelegateActionParams extends DelegateParams {
  confidence?: ConfidenceFilter;
}

export async function delegateAction(
  mctx: ActionContext,
  params: DelegateActionParams,
): Promise<ActionResult> {
  try {
    const packet = await buildDelegatePacket(mctx, params);
    const confidence = params.confidence ?? "high";
    return {
      text: renderDelegatePrompt(packet, confidence),
      details: {
        mode: packet.mode,
        files: packet.files.map((f) => f.path),
        ruleGroups: packet.rules.length,
        diffBytes: Buffer.byteLength(packet.diff, "utf8"),
        diffTruncated: packet.diffTruncated,
        command: packet.command,
      },
      isError: false,
    };
  } catch (error) {
    return actionError(error);
  }
}

/**
 * `ocr scan` has no ref range, effort preset or review-only filters. Refuse those
 * combinations instead of building scan args that silently ignore them.
 */
function assertScanCompatible(operation: string, params: ReviewParams): void {
  const unsupported = [
    params.from !== undefined ? "--from" : undefined,
    params.to !== undefined ? "--to" : undefined,
    params.commit !== undefined ? "--commit" : undefined,
    params.effort !== undefined ? "--effort" : undefined,
    params.analysis === true ? "--analysis" : undefined,
    params.noFilter === true ? "--no-filter" : undefined,
  ].filter((flag): flag is string => flag !== undefined);
  if (unsupported.length > 0) {
    throw new OcrError(
      "input",
      `${operation} in scan mode does not support ${unsupported.join(", ")}. Remove them, or review a diff without --scan/--path.`,
    );
  }
}

export interface FixActionParams extends ReviewActionParams {
  scan?: boolean;
  path?: string;
  includeLowConfidence?: boolean;
  dryRun?: boolean;
}

export async function fixAction(
  mctx: ActionContext,
  params: FixActionParams,
): Promise<ActionResult> {
  try {
    // `preview` belongs to review/scan; forwarding it here would parse a preview
    // payload as findings and silently fix nothing.
    if (params.preview === true) {
      return actionError(
        new OcrError(
          "input",
          "Fix does not support --preview: use --dry-run to see the proposed edits without writing.",
        ),
      );
    }
    const scanMode = params.scan === true || (params.path !== undefined && params.path.length > 0);
    if (scanMode) assertScanCompatible("Fix", params);
    const scanParams: ScanParams = {
      ...(params.path !== undefined ? { path: params.path } : {}),
      ...(params.repo !== undefined ? { repo: params.repo } : {}),
      ...(params.background !== undefined ? { background: params.background } : {}),
      ...(params.backgroundFile !== undefined ? { backgroundFile: params.backgroundFile } : {}),
      ...(params.exclude !== undefined ? { exclude: params.exclude } : {}),
      ...(params.rule !== undefined ? { rule: params.rule } : {}),
      ...(params.output !== undefined ? { output: params.output } : {}),
      ...(params.resume !== undefined ? { resume: params.resume } : {}),
      ...(params.model !== undefined ? { model: params.model } : {}),
      ...(params.provider !== undefined ? { provider: params.provider } : {}),
      ...(params.concurrency !== undefined ? { concurrency: params.concurrency } : {}),
      ...(params.timeout !== undefined ? { timeout: params.timeout } : {}),
      ...(params.maxTokens !== undefined ? { maxTokens: params.maxTokens } : {}),
      ...(params.maxTokensBudget !== undefined ? { maxTokensBudget: params.maxTokensBudget } : {}),
      ...(params.maxTools !== undefined ? { maxTools: params.maxTools } : {}),
      ...(params.maxGitProcs !== undefined ? { maxGitProcs: params.maxGitProcs } : {}),
      ...(params.progress !== undefined ? { progress: params.progress } : {}),
    };
    const outcome = scanMode
      ? await performScan(mctx, scanParams, { confidence: "all" })
      : await performReview(mctx, params, { confidence: "all" });

    const confidence: ConfidenceFilter = params.includeLowConfidence === true ? "all" : "high";
    const report = await applyFixes(mctx, outcome.allFindings, {
      confidence,
      dryRun: params.dryRun === true,
      workspace: params.repo,
    });
    const fixable = filterFindings(
      outcome.allFindings.filter(
        (f) => f.suggestionCode !== undefined && f.existingCode !== undefined,
      ),
      confidence,
    );
    let text = summarizeReview(
      { ...outcome, findings: filterFindings(outcome.allFindings, confidence) },
      {
        label: "OCR fix",
        scope: scopeLabel(params),
        confidence,
        ...costOptions(params),
      },
    );
    text += `\n\n${formatFixReport(report, params.dryRun === true ? "Fix plan (dry run)" : "Fix results")}`;
    if (mctx.ui !== undefined && params.interactive === true && outcome.findings.length > 0) {
      await presentFindings(mctx.ui, outcome.findings, { cwd: mctx.cwd, workspace: params.repo });
      text += "\n\n_Interactive navigator closed._";
    }
    return {
      text,
      details: {
        applied: report.applied.length,
        skipped: report.skipped.length,
        failed: report.failed,
        files: report.files,
        fixable: fixable.length,
        dryRun: report.dryRun,
        command: outcome.command,
        sessionId: outcome.sessionId,
      },
      isError: outcome.failed || report.failed.length > 0,
    };
  } catch (error) {
    return actionError(error);
  }
}

export interface LoopActionParams extends ReviewActionParams {
  mode?: "review" | "scan";
  path?: string;
  maxRounds?: number;
  stopOnClean?: boolean;
  includeLowConfidence?: boolean;
}

export async function loopAction(
  mctx: ActionContext,
  params: LoopActionParams,
): Promise<ActionResult> {
  try {
    if (params.preview === true) {
      return actionError(
        new OcrError(
          "input",
          "Loop applies fixes, so it has no preview: run `review --preview` first, or use --max-rounds.",
        ),
      );
    }
    const {
      mode,
      path,
      maxRounds,
      stopOnClean,
      includeLowConfidence,
      confidence: _confidence,
      interactive: _interactive,
      ...review
    } = params;
    const modeValue = mode ?? (path !== undefined ? "scan" : "review");
    if (modeValue === "scan") assertScanCompatible("Loop", review);
    const scan: ScanParams = {
      ...(path !== undefined ? { path } : {}),
      ...(review.repo !== undefined ? { repo: review.repo } : {}),
      ...(review.background !== undefined ? { background: review.background } : {}),
      ...(review.backgroundFile !== undefined ? { backgroundFile: review.backgroundFile } : {}),
      ...(review.exclude !== undefined ? { exclude: review.exclude } : {}),
      ...(review.rule !== undefined ? { rule: review.rule } : {}),
      ...(review.output !== undefined ? { output: review.output } : {}),
      ...(review.resume !== undefined ? { resume: review.resume } : {}),
      ...(review.model !== undefined ? { model: review.model } : {}),
      ...(review.provider !== undefined ? { provider: review.provider } : {}),
      ...(review.concurrency !== undefined ? { concurrency: review.concurrency } : {}),
      ...(review.timeout !== undefined ? { timeout: review.timeout } : {}),
      ...(review.maxTokens !== undefined ? { maxTokens: review.maxTokens } : {}),
      ...(review.maxTokensBudget !== undefined ? { maxTokensBudget: review.maxTokensBudget } : {}),
      ...(review.maxTools !== undefined ? { maxTools: review.maxTools } : {}),
      ...(review.maxGitProcs !== undefined ? { maxGitProcs: review.maxGitProcs } : {}),
      ...(review.progress !== undefined ? { progress: review.progress } : {}),
    };
    const loopParams: LoopParams = {
      mode: modeValue,
      review,
      scan,
      ...(maxRounds !== undefined ? { maxRounds } : {}),
      ...(stopOnClean !== undefined ? { stopOnClean } : {}),
      ...(includeLowConfidence !== undefined ? { includeLowConfidence } : {}),
    };
    const result = await runLoopMode(mctx, loopParams);
    const rows = result.rounds.map(
      (round) =>
        `| ${round.verification ? "verify" : String(round.round)} | ${String(round.findings)} | ${String(round.applied)} | ${String(round.resolved)} | ${String(round.introduced)} | ${round.note} |`,
    );
    const confidence: ConfidenceFilter = params.includeLowConfidence === true ? "all" : "high";
    const lines = [
      "## OCR fix-and-re-review loop",
      "",
      `Stopped because: **${result.stoppedBecause}** · fixes applied: ${String(result.applied)}`,
      "",
      "| round | findings | fixes | resolved | new | note |",
      "| --- | --- | --- | --- | --- | --- |",
      ...rows,
      "",
    ];
    if (result.findings.length > 0) {
      lines.push(`### Remaining findings (${confidence})`, "");
      for (const finding of result.findings.slice(0, 10)) {
        lines.push(
          `- **${finding.severity}** \`${finding.path}:${String(finding.startLine)}\` — ${truncate(finding.content, 140)}`,
        );
      }
      if (result.findings.length > 10)
        lines.push(`- …and ${String(result.findings.length - 10)} more`);
    } else {
      lines.push("### No remaining findings ✅");
    }
    if (mctx.ui !== undefined && params.interactive === true && result.findings.length > 0) {
      await presentFindings(mctx.ui, result.findings, { cwd: mctx.cwd, workspace: params.repo });
    }
    return {
      text: lines.join("\n"),
      details: {
        rounds: result.rounds,
        applied: result.applied,
        stoppedBecause: result.stoppedBecause,
        sessionId: result.sessionId,
        command: result.command,
      },
      isError: false,
    };
  } catch (error) {
    return actionError(error);
  }
}

export interface ViewerActionParams {
  action?: "start" | "stop";
  addr?: string;
  open?: "auto" | "always" | "never";
}

function viewerAdvice(handle: ViewerHandle): string {
  if (handle.url === undefined) {
    return "The viewer may need a moment; the log above has the latest output.";
  }
  const stop = 'Stop it with `action: "stop"` when done.';
  return handle.reused
    ? `An earlier call started this viewer and it is still serving. ${stop}`
    : `Open the URL in a browser. ${stop}`;
}

export async function viewerAction(
  mctx: ActionContext,
  params: ViewerActionParams,
): Promise<ActionResult> {
  try {
    if (params.action === "stop") {
      const stopped = await stopViewer(params.addr !== undefined ? { addr: params.addr } : {});
      mctx.ui?.notify(stopped.message, stopped.stopped ? "info" : "warning");
      return {
        text: [
          stopped.stopped ? "## OCR viewer stopped" : "## No running OCR viewer to stop",
          "",
          stopped.message,
        ].join("\n"),
        details: { stopped: stopped.stopped, pid: stopped.pid, url: stopped.url },
        isError: false,
      };
    }
    const handle = await launchViewer({
      cwd: mctx.cwd,
      ...(params.addr !== undefined ? { addr: params.addr } : {}),
      ...(params.open !== undefined ? { open: params.open } : {}),
    });
    if (handle.exited) {
      const collision = /address already in use/i.test(handle.output);
      return {
        text: [
          "## OCR viewer exited immediately",
          "",
          "```",
          handle.output || "(no output)",
          "```",
          "",
          `Command: \`${[ocrBin(), ...buildViewerArgs(params)].join(" ")}\``,
          ...(collision
            ? [
                "",
                'Another process holds that port. Stop the viewer this tool started with `action: "stop"`, or pass a different `addr`.',
              ]
            : []),
        ].join("\n"),
        details: { command: handle.command, logFile: handle.logFile },
        isError: true,
      };
    }
    const lines = [
      handle.reused ? "## OCR viewer already running" : "## OCR viewer started",
      "",
      handle.url !== undefined
        ? `URL: ${handle.url}`
        : "URL: not detected yet (check the log below).",
      "",
      `PID: ${String(handle.pid ?? "unknown")}${
        handle.logFile.length > 0 ? ` · log: \`${handle.logFile}\`` : ""
      }`,
      `Command: \`${[ocrBin(), ...buildViewerArgs(params)].join(" ")}\``,
      "",
      viewerAdvice(handle),
    ];
    if (handle.output.length > 0 && handle.url === undefined) {
      lines.push("", "```", handle.output.slice(0, 1000), "```");
    }
    mctx.ui?.notify(
      handle.url !== undefined ? `OCR viewer: ${handle.url}` : "OCR viewer started",
      "info",
    );
    return {
      text: lines.join("\n"),
      details: {
        url: handle.url,
        pid: handle.pid,
        logFile: handle.logFile,
        command: handle.command,
        reused: handle.reused,
      },
      isError: false,
    };
  } catch (error) {
    return actionError(error);
  }
}

export interface ConfigActionParams {
  action?: "show" | "set" | "unset" | "test";
  key?: string;
  value?: string;
  reveal?: boolean;
}

export async function configAction(
  mctx: ActionContext,
  params: ConfigActionParams,
): Promise<ActionResult> {
  const action =
    params.action ?? (params.key !== undefined && params.value !== undefined ? "set" : "show");
  try {
    if (action === "show") {
      const view = await readOcrConfig(ocrConfigPath());
      if (!view.exists) {
        return {
          text: [
            "## OCR config",
            "",
            `No config found at \`${view.path}\`.`,
            "",
            "Create one with: `/ocr-config set provider <name>` and `/ocr-config set model <model>`.",
          ].join("\n"),
          details: { path: view.path, exists: false },
          isError: false,
        };
      }
      const shown = params.reveal === true ? view.config : view.redacted;
      return {
        text: [
          "## OCR config",
          "",
          `Path: \`${view.path}\`${params.reveal === true ? " (secrets revealed)" : " (secrets redacted)"}`,
          "",
          "```json",
          JSON.stringify(shown ?? {}, null, 2),
          "```",
        ].join("\n"),
        details: { path: view.path, exists: true, config: view.redacted },
        isError: false,
      };
    }
    if (action === "set") {
      if (params.key === undefined || params.value === undefined) {
        return {
          text: "Usage: `/ocr-config set <key> <value>`\n\nExamples: `provider anthropic`, `model claude-opus-4-6`, `providers.anthropic.api_key …`.",
          details: {},
          isError: true,
        };
      }
      await setOcrConfig(mctx, params.key, params.value);
      return {
        text: `Set \`${params.key}\` for ocr. Run \`/ocr-config test\` to verify connectivity.`,
        details: { key: params.key },
        isError: false,
      };
    }
    if (action === "unset") {
      if (params.key === undefined) {
        return { text: "Usage: `/ocr-config unset <key>`", details: {}, isError: true };
      }
      await unsetOcrConfig(mctx, params.key);
      return {
        text: `Removed \`${params.key}\` from ocr config.`,
        details: { key: params.key },
        isError: false,
      };
    }
    const result = await testLlm(mctx);
    return {
      text: [
        `## ocr llm test: ${result.ok ? "ok ✅" : "failed ❌"}`,
        "",
        "```",
        result.output,
        "```",
        ...(result.hint !== undefined ? ["", result.hint] : []),
      ].join("\n"),
      details: { ok: result.ok, output: result.output },
      isError: !result.ok,
    };
  } catch (error) {
    return actionError(error);
  }
}

/* -------------------------------------------------------------------------- */
/* Setup doctor and auth helpers                                              */
/* -------------------------------------------------------------------------- */

export type AuthState = "signed-in" | "signed-out" | "unknown";

export interface AuthProbe {
  ok: boolean;
  status: AuthState;
  signedIn: boolean;
  /** Trimmed, redacted output of `ocr auth status`. */
  text: string;
  command: string[];
}

const GIT_MINIMUM = ">=2.41";

/** One exact upgrade command, chosen from the running platform. */
function gitNextCommand(missing: boolean): string {
  if (process.platform === "darwin") return missing ? "brew install git" : "brew upgrade git";
  if (process.platform === "win32") {
    return missing ? "winget install Git.Git" : "winget upgrade Git.Git";
  }
  return missing ? "sudo apt-get install git" : "sudo apt-get install --only-upgrade git";
}

/** `ocr auth status` is read-only and does not prompt; login is never run here. */
export async function probeAuth(mctx: ModeContext): Promise<AuthProbe> {
  const command = buildAuthStatusArgs();
  let result: Awaited<ReturnType<typeof runOcr>>;
  try {
    result = await runOcr(mctx.host, command, {
      cwd: mctx.cwd,
      signal: mctx.signal,
      timeoutMs: 30_000,
    });
  } catch (error) {
    return {
      ok: false,
      status: "unknown",
      signedIn: false,
      text: redactErrorText(error instanceof Error ? error.message : String(error)),
      command,
    };
  }
  const raw = (result.stdout.trim() || result.stderr.trim()).trim();
  const text = redactErrorText(raw);
  // This command exits 0 even when signed out, so the state comes from the text.
  const signedOut = /not signed in|not authenticated|no .*registration|auth login/i.test(text);
  const status: AuthState = signedOut
    ? "signed-out"
    : result.ok && text.length > 0
      ? "signed-in"
      : "unknown";
  return { ok: result.ok, status, signedIn: status === "signed-in", text, command };
}

function recordOf(value: JsonValue | undefined): Record<string, JsonValue> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, JsonValue>)
    : undefined;
}

function textField(
  record: Record<string, JsonValue> | undefined,
  keys: readonly string[],
): string | undefined {
  if (record === undefined) return undefined;
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.trim().length > 0) return value.trim();
  }
  return undefined;
}

function numberField(
  record: Record<string, JsonValue> | undefined,
  keys: readonly string[],
): number | undefined {
  if (record === undefined) return undefined;
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "number" && Number.isFinite(value)) return value;
  }
  return undefined;
}

function boolField(
  record: Record<string, JsonValue> | undefined,
  keys: readonly string[],
): boolean | undefined {
  if (record === undefined) return undefined;
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "boolean") return value;
  }
  return undefined;
}

export interface DoctorConfig {
  path: string;
  exists: boolean;
  provider?: string;
  model?: string;
  /** Set when the file exists but could not be parsed; the content is never echoed. */
  error?: string;
}

export interface DoctorReport {
  ready: boolean;
  ocr: Awaited<ReturnType<typeof probeOcr>>;
  git: Awaited<ReturnType<typeof probeGit>>;
  auth: AuthProbe;
  config: DoctorConfig;
  projectRule: { path: string; exists: boolean };
}

/** Provider/model from the already-redacted config; secrets are never copied. */
function selectedModel(config: JsonValue | undefined): Pick<DoctorConfig, "provider" | "model"> {
  const record = recordOf(config);
  const provider = textField(record, ["provider"]);
  const model =
    textField(record, ["model"]) ??
    textField(recordOf(record?.["llm"]), ["model"]) ??
    textField(recordOf(recordOf(record?.["custom_providers"])?.[provider ?? ""]), ["model"]);
  return {
    ...(provider !== undefined ? { provider } : {}),
    ...(model !== undefined ? { model } : {}),
  };
}

export interface DoctorOptions {
  /** Test seam; the command always reports the real config path. */
  configPath?: string;
}

/**
 * Read-only readiness report. Never writes config, tokens or rule files, and
 * never installs or upgrades anything: every gap names one exact next command.
 */
export async function doctorReport(
  mctx: ModeContext,
  opts: DoctorOptions = {},
): Promise<DoctorReport> {
  const ocr = await probeOcr(mctx.host, mctx.cwd);
  const configPath = opts.configPath ?? ocrConfigPath();
  const rulePath = join(mctx.cwd, ".opencodereview", "rule.json");
  const [git, config, projectRule] = await Promise.all([
    probeGit(mctx.host, mctx.cwd),
    readOcrConfig(configPath)
      .then((view): DoctorConfig => {
        if (!view.exists) return { path: view.path, exists: false };
        return { path: view.path, exists: true, ...selectedModel(view.redacted) };
      })
      // A parse error may quote config content (usually API keys); never display it.
      .catch((): DoctorConfig => ({
        path: configPath,
        exists: true,
        error: "could not parse this file; check it with `/ocr-config show`.",
      })),
    stat(rulePath).then(
      (info) => ({ path: rulePath, exists: info.isFile() }),
      () => ({ path: rulePath, exists: false }),
    ),
  ]);
  const auth = ocr.available
    ? await probeAuth(mctx)
    : {
        ok: false,
        status: "unknown" as const,
        signedIn: false,
        text: "ocr is not available, so auth state could not be checked.",
        command: buildAuthStatusArgs(),
      };
  const ready = ocr.available && ocr.supported === true && git.available && git.supported === true;
  return { ready, ocr, git, auth, config, projectRule };
}

function renderDoctor(report: DoctorReport): string {
  const lines = ["## OCR setup check", ""];
  const ocr = report.ocr;
  if (!ocr.available) {
    lines.push(`- **ocr**: not runnable ❌ — ${ocr.message ?? "not found on PATH"}`);
  } else if (ocr.supported !== true) {
    lines.push(
      `- **ocr**: \`${ocr.version ?? "unknown"}\` · outside >=1.14 <2 ❌ — ${ocr.message ?? "unsupported version"}`,
    );
  } else {
    lines.push(`- **ocr**: \`${ocr.version ?? "unknown"}\` · supported (>=1.14 <2) ✅`);
  }

  const git = report.git;
  if (!git.available) {
    lines.push(
      `- **git**: not runnable ❌ — ${git.message ?? "not found on PATH"} · needs ${GIT_MINIMUM}`,
    );
  } else if (git.supported !== true) {
    lines.push(
      `- **git**: \`${git.version ?? "unknown"}\` · needs ${GIT_MINIMUM} ❌ — ${git.message ?? "too old"}`,
    );
  } else {
    lines.push(`- **git**: \`${git.version ?? "unknown"}\` · ${GIT_MINIMUM} ✅`);
  }

  if (report.auth.signedIn) {
    lines.push(`- **auth**: signed in ✅ — ${report.auth.text || "ocr auth status"}`);
  } else if (!ocr.available) {
    lines.push("- **auth**: not checked (ocr is unavailable)");
  } else {
    lines.push(
      "- **auth**: not signed in — set a provider API key or run `ocr auth login` (optional when a provider key works)",
    );
  }

  const config = report.config;
  if (!config.exists) {
    lines.push(`- **config**: \`${config.path}\` not found (defaults apply)`);
  } else if (config.error !== undefined) {
    lines.push(`- **config**: \`${config.path}\` exists but ${config.error}`);
  } else {
    const selection = [
      config.provider !== undefined ? `provider \`${config.provider}\`` : "provider not set",
      config.model !== undefined ? `model \`${config.model}\`` : "model not set",
    ].join(" · ");
    lines.push(`- **config**: \`${config.path}\` · ${selection} (secrets redacted)`);
  }

  lines.push(
    `- **project rules**: \`${report.projectRule.path}\` ${report.projectRule.exists ? "exists ✅" : "not found (optional)"}`,
  );

  const next: string[] = [];
  if (!ocr.available) {
    next.push(`- Install ocr: \`npm i -g ${INSTALL_PACKAGE}\`, then rerun \`/ocr-setup\`.`);
  } else if (ocr.supported !== true) {
    next.push(`- Upgrade ocr: \`npm i -g ${INSTALL_PACKAGE}@latest\`, then rerun \`/ocr-setup\`.`);
  }
  if (!git.available || git.supported !== true) {
    next.push(`- Upgrade git to ${GIT_MINIMUM}: \`${gitNextCommand(!git.available)}\`.`);
  }
  if (ocr.available && !report.auth.signedIn) {
    next.push(
      "- Optional: authenticate with `ocr auth login`, or keep using a provider API key (`/ocr-config`).",
    );
  }
  if (next.length > 0) lines.push("", "### Next steps", "", ...next);

  lines.push(
    "",
    "_Git history is only needed for diff modes; `--preview` works before the first commit._",
    "",
    "Run `/ocr-review --preview`, then `/ocr-review`.",
  );
  return lines.join("\n");
}

export async function doctorAction(
  mctx: ActionContext,
  opts: DoctorOptions = {},
): Promise<ActionResult> {
  try {
    const report = await doctorReport(mctx, opts);
    return {
      text: renderDoctor(report),
      details: {
        ready: report.ready,
        ocr: report.ocr,
        git: report.git,
        auth: report.auth,
        config: report.config,
        projectRule: report.projectRule,
      },
      isError: false,
    };
  } catch (error) {
    return actionError(error);
  }
}

/* -------------------------------------------------------------------------- */
/* Auth helpers                                                               */
/* -------------------------------------------------------------------------- */

export type AuthAction = "status" | "login" | "providers" | "models";

export interface AuthActionParams {
  action?: AuthAction;
}

const AUTH_HINTS: Record<Exclude<AuthAction, "login">, string> = {
  status: "Check that ocr is installed and in the supported range (>=1.14 <2), then retry.",
  providers: "Check that ocr is installed and up to date (>=1.14 <2), then retry.",
  models: "If you are not signed in, run `ocr auth login` in a terminal, then retry.",
};

/** Read-only auth inspection. `login` prints the command and never runs it. */
export async function authAction(
  mctx: ActionContext,
  params: AuthActionParams = {},
): Promise<ActionResult> {
  const action = params.action ?? "status";
  if (action === "login") {
    const command = [ocrBin(), ...buildAuthLoginArgs()].join(" ");
    return {
      text: [
        "## Sign in to OCR",
        "",
        "Run this in your terminal. It may need a browser or TTY, so pi does not run it:",
        "",
        "```bash",
        command,
        "```",
        "",
        "Then check the result with `/ocr-auth status`.",
      ].join("\n"),
      details: { action, command: buildAuthLoginArgs(), ran: false },
      isError: false,
    };
  }

  const command =
    action === "providers"
      ? buildLlmProvidersArgs()
      : action === "models"
        ? buildLlmModelsArgs()
        : buildAuthStatusArgs();
  try {
    const result = await runOcr(mctx.host, command, {
      cwd: mctx.cwd,
      signal: mctx.signal,
      timeoutMs: 30_000,
    });
    const raw = (result.stdout.trim() || result.stderr.trim()).trim();
    const output = redactErrorText(raw);
    if (!result.ok) {
      const detail = output || `exit ${String(result.code)}`;
      return {
        text: `**ocr auth ${action} failed**: ${detail}\n\n${AUTH_HINTS[action]}`,
        details: { action, command, ok: false },
        isError: true,
      };
    }
    return {
      text: [`## ocr auth ${action}`, "", "```", output || "(no output)", "```"].join("\n"),
      details: { action, command, ok: true, output },
      isError: false,
    };
  } catch (error) {
    return actionError(error);
  }
}

/* -------------------------------------------------------------------------- */
/* Sessions                                                                   */
/* -------------------------------------------------------------------------- */

export interface SessionEntry {
  id: string;
  mode: string;
  started: string;
  files: number;
  comments: number;
  filePath?: string;
  repoDir?: string;
}

export interface SkippedSession {
  id?: string;
  reason: string;
}

export interface SessionListing {
  sessions: SessionEntry[];
  skipped: SkippedSession[];
}

const SESSION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Parse `ocr session list --json`, keeping only entries that can be resumed. */
export function parseSessionList(raw: JsonValue): SessionListing {
  if (!Array.isArray(raw)) {
    return {
      sessions: [],
      skipped: [{ reason: "ocr session list did not return a JSON array." }],
    };
  }
  const sessions: SessionEntry[] = [];
  const skipped: SkippedSession[] = [];
  for (const item of raw) {
    const record = recordOf(item);
    if (record === undefined) {
      skipped.push({ reason: "Entry is not a session object." });
      continue;
    }
    const id = textField(record, ["session_id", "sessionId", "id"]);
    if (id === undefined || !SESSION_ID_RE.test(id)) {
      skipped.push({ reason: "Entry has no valid session id." });
      continue;
    }
    if (boolField(record, ["aborted"]) === true) {
      skipped.push({ id, reason: "aborted before it finished" });
      continue;
    }
    const filePath = textField(record, ["file_path", "filePath"]);
    const repoDir = textField(record, ["repo_dir", "repoDir"]);
    sessions.push({
      id,
      mode: textField(record, ["review_mode", "reviewMode", "mode"]) ?? "review",
      started: textField(record, ["start_time", "startTime", "started"]) ?? "",
      files: numberField(record, ["completed_files", "files"]) ?? 0,
      comments: numberField(record, ["total_comments", "comments"]) ?? 0,
      ...(filePath !== undefined ? { filePath } : {}),
      ...(repoDir !== undefined ? { repoDir } : {}),
    });
  }
  return { sessions, skipped };
}

function sessionLabel(session: SessionEntry): string {
  const when = session.started.replace("T", " ").replace(/Z$/, "").slice(0, 16) || "unknown time";
  return `${when} · ${session.mode} · ${String(session.files)} file(s) · ${String(session.comments)} comment(s) · ${session.id}`;
}

/** `ocr` records whole-file runs as `full_scan`; both spellings resume through scan. */
function isScanSession(session: SessionEntry): boolean {
  return /scan/i.test(session.mode);
}

function skippedText(skipped: readonly SkippedSession[]): string[] {
  if (skipped.length === 0) return [];
  return [
    "",
    `_Skipped ${String(skipped.length)} unusable session(s):_`,
    ...skipped.map(
      (entry) => `- ${entry.id !== undefined ? `\`${entry.id}\`: ` : ""}${entry.reason}`,
    ),
  ];
}

/** List saved sessions, then resume the selected one through its review/scan path. */
export async function sessionsAction(mctx: ActionContext): Promise<ActionResult> {
  try {
    const listArgs = buildSessionListArgs({ json: true });
    const result = await runOcr(mctx.host, listArgs, {
      cwd: mctx.cwd,
      signal: mctx.signal,
      timeoutMs: DEFAULT_QUICK_TIMEOUT_MS,
    });
    if (!result.ok) throw failureFromRun(result, "ocr session list");
    const parsed = parseSessionList(parseJsonLoose(result.stdout));

    const resumable: SessionEntry[] = [];
    const skipped = [...parsed.skipped];
    for (const session of parsed.sessions) {
      if (session.filePath !== undefined) {
        const exists = await stat(session.filePath).then(
          (info) => info.isFile(),
          () => false,
        );
        if (!exists) {
          skipped.push({ id: session.id, reason: "session file is missing or was deleted" });
          continue;
        }
      }
      resumable.push(session);
    }

    const details = {
      command: listArgs,
      sessions: resumable.map((session) => session.id),
      skipped,
    };

    if (resumable.length === 0) {
      return {
        text: [
          "## OCR sessions",
          "",
          "No resumable review sessions were found in this repository.",
          ...skippedText(skipped),
        ].join("\n"),
        details,
        isError: false,
      };
    }
    if (mctx.ui?.select === undefined) {
      return {
        text: [
          `## OCR sessions (${String(resumable.length)})`,
          "",
          ...resumable.map((session) => `- ${sessionLabel(session)}`),
          "",
          "_Resume one with `/ocr-review --resume <id>`._",
          ...skippedText(skipped),
        ].join("\n"),
        details,
        isError: false,
      };
    }

    const labels = resumable.map((session) => sessionLabel(session));
    const choice = await mctx.ui.select(
      `Resume an OCR session (${String(resumable.length)})`,
      labels,
    );
    if (choice === undefined) {
      return {
        text: ["No session selected; nothing was resumed.", ...skippedText(skipped)].join("\n"),
        details,
        isError: false,
      };
    }
    const index = labels.indexOf(choice);
    const session = resumable[index];
    if (session === undefined) {
      return {
        text: "That selection did not match a saved session; nothing was resumed.",
        details,
        isError: true,
      };
    }

    mctx.ui.setStatus("ocr", `Resuming OCR session ${session.id.slice(0, 8)}…`);
    const outcome = isScanSession(session)
      ? await scanAction(mctx, { resume: session.id, confidence: "high" })
      : await reviewAction(mctx, { resume: session.id, confidence: "high" });
    const text = [
      `Resuming OCR session \`${session.id}\` (${session.mode}).`,
      "",
      outcome.text,
      ...skippedText(skipped),
    ].join("\n");
    return {
      text,
      details: { ...outcome.details, resumed: session.id, skipped },
      isError: outcome.isError,
    };
  } catch (error) {
    return actionError(error);
  }
}

export interface RulesActionParams {
  action?: "check" | "scaffold";
  paths?: string[];
  repo?: string;
  rule?: string;
  scope?: "project" | "global";
  overwrite?: boolean;
}

export async function rulesAction(
  mctx: ActionContext,
  params: RulesActionParams,
): Promise<ActionResult> {
  const action =
    params.action ?? (params.paths !== undefined && params.paths.length > 0 ? "check" : "scaffold");
  try {
    if (action === "check") {
      if (params.paths === undefined || params.paths.length === 0) {
        return {
          text: "Usage: `/ocr-rules check <path> [path…]` (or `--path a.ts,b.ts`).",
          details: {},
          isError: true,
        };
      }
      const results = await checkRules(mctx, params.paths, {
        ...(params.repo !== undefined ? { repo: params.repo } : {}),
        ...(params.rule !== undefined ? { rule: params.rule } : {}),
      });
      const text = [
        "## Effective review rules",
        "",
        ...results.map((result) =>
          [
            `### \`${result.path}\`${result.ok ? "" : " — ocr reported an error"}`,
            "",
            "```",
            result.text,
            "```",
            "",
          ].join("\n"),
        ),
        "_Precedence: `--rule` → `./.opencodereview/rule.json` → `~/.opencodereview/rule.json` → built-ins._",
      ].join("\n");
      return {
        text,
        details: { results: results.map((r) => ({ path: r.path, ok: r.ok })) },
        isError: results.some((r) => !r.ok),
      };
    }
    const scaffold = await scaffoldRuleFile({
      cwd: mctx.cwd,
      scope: params.scope ?? "project",
      overwrite: params.overwrite === true,
    });
    return {
      text: [
        `## Rule file ${scaffold.created ? "created" : "already exists"}`,
        "",
        `Path: \`${scaffold.path}\``,
        "",
        "```json",
        JSON.stringify(scaffold.content, null, 2),
        "```",
        ...(scaffold.created ? [] : ["", "Pass `--overwrite` to replace the existing file."]),
      ].join("\n"),
      details: { path: scaffold.path, created: scaffold.created },
      isError: false,
    };
  } catch (error) {
    return actionError(error);
  }
}

export interface PrActionParams {
  ref: string;
  post?: boolean;
  confidence?: ConfidenceFilter;
  effort?: "low" | "medium" | "high";
  background?: string;
  backgroundFile?: string;
  repo?: string;
  concurrency?: number;
  timeout?: number;
  model?: string;
  provider?: string;
  exclude?: string;
  resume?: string;
  rule?: string;
  maxGitProcs?: number;
  output?: string;
  interactive?: boolean;
}

export async function prAction(mctx: ActionContext, params: PrActionParams): Promise<ActionResult> {
  try {
    const host = abortableHost(mctx);
    // Fetch, review and fix must all run in the same checkout; resolve a
    // relative `--repo` against the session cwd, not process.cwd().
    const workspace = params.repo !== undefined ? resolve(mctx.cwd, params.repo) : mctx.cwd;
    const detected = await detectPrTool(host, workspace);
    if (detected.tool === undefined) {
      throw new OcrError(
        "unsupported",
        detected.message ?? "No PR CLI available.",
        "Install `gh` (GitHub) or `glab` (GitLab) and authenticate it.",
      );
    }
    const pr = await viewPr(host, workspace, params.ref, detected.tool);
    if (pr.number === 0) {
      throw new OcrError("parse", `Could not determine the PR/MR number for "${params.ref}".`);
    }
    const refs = await preparePrRefs(host, workspace, pr);
    const background = [pr.title, pr.body, params.background ?? ""]
      // oxlint-disable-next-line no-control-regex
      .map((s) => s.replace(/[\r\n\u0000-\u001f]+/gu, " ").trim())
      .filter((s) => s.length > 0)
      .join(" — ")
      .replace(/^-+/u, "")
      .trim()
      .slice(0, 20_000);
    const outcome = await performReview(
      mctx,
      {
        from: refs.from,
        to: refs.to,
        background,
        ...(params.backgroundFile !== undefined ? { backgroundFile: params.backgroundFile } : {}),
        ...(params.effort !== undefined ? { effort: params.effort } : {}),
        repo: workspace,
        ...(params.concurrency !== undefined ? { concurrency: params.concurrency } : {}),
        ...(params.timeout !== undefined ? { timeout: params.timeout } : {}),
        ...(params.model !== undefined ? { model: params.model } : {}),
        ...(params.provider !== undefined ? { provider: params.provider } : {}),
        ...(params.exclude !== undefined ? { exclude: params.exclude } : {}),
        ...(params.resume !== undefined ? { resume: params.resume } : {}),
        ...(params.rule !== undefined ? { rule: params.rule } : {}),
        ...(params.maxGitProcs !== undefined ? { maxGitProcs: params.maxGitProcs } : {}),
        ...(params.output !== undefined ? { output: params.output } : {}),
      },
      { confidence: params.confidence ?? "high" },
    );
    let postMessage: string | undefined;
    let posted = false;
    let postFailed = false;
    if (params.post === true) {
      const result = await postPrReview(host, workspace, pr, outcome.findings, async () => {
        if (mctx.ui === undefined) return false;
        return mctx.ui.confirm(
          `Post ${String(outcome.findings.length)} comment(s)?`,
          `${pr.tool === "gh" ? "PR" : "MR"} #${String(pr.number)} "${pr.title}" will receive a review with inline comments.`,
        );
      });
      postMessage = result.message;
      posted = result.posted;
      postFailed = result.failed === true;
    }
    const summary = summarizeReview(outcome, {
      label: `${pr.tool === "gh" ? "PR" : "MR"} #${String(pr.number)} review`,
      scope: `${refs.from}...${refs.to}`,
      confidence: params.confidence ?? "high",
      ...costOptions(params),
    });
    let text = summary;
    if (postMessage !== undefined) text += `\n\n**Post status:** ${postMessage}`;
    else if (outcome.findings.length > 0) {
      text += "\n\n_Not posted. Re-run with `--post` to publish after confirmation._";
    }
    if (mctx.ui !== undefined && params.interactive === true && outcome.findings.length > 0) {
      await presentFindings(mctx.ui, outcome.findings, { cwd: mctx.cwd });
    }
    return {
      text,
      details: {
        pr: { number: pr.number, title: pr.title, url: pr.url, tool: pr.tool },
        posted,
        findings: outcome.findings,
        bodyPreview: formatPrReviewBody(outcome.findings, outcome.parsed.summary),
        command: outcome.command,
      },
      isError: outcome.failed || postFailed,
    };
  } catch (error) {
    return actionError(error);
  }
}
