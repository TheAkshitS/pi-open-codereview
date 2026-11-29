/**
 * Actions shared by tools and slash commands. Each action returns ready-to-show
 * text plus machine-readable details; no pi registration happens here.
 */

import {
  buildViewerArgs,
  filterFindings,
  ocrBin,
  type DelegateParams,
  type ReviewParams,
  type ScanParams,
} from "./cli.ts";
import {
  applyFixes,
  buildDelegatePacket,
  checkRules,
  detectPrTool,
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
import { OcrError, type ConfidenceFilter, type ParsedPreview } from "./types.ts";

export interface ActionResult {
  text: string;
  details: Record<string, unknown>;
  isError: boolean;
}

export interface ActionContext extends ModeContext {
  ui?: UiHost;
}

function actionError(error: unknown): ActionResult {
  if (error instanceof OcrError) {
    const hint = error.hint !== undefined ? `\n\n${error.hint}` : "";
    return {
      text: `**${titleFor(error.kind)}**: ${error.message}${hint}`,
      details: { kind: error.kind, hint: error.hint },
      isError: true,
    };
  }
  const message = error instanceof Error ? error.message : String(error);
  return { text: `**ocr failed**: ${message}`, details: {}, isError: true };
}

function titleFor(kind: OcrError["kind"]): string {
  switch (kind) {
    case "missing-binary":
      return "ocr is not installed";
    case "missing-git":
      return "git is not available";
    case "git-too-old":
      return "git is too old";
    case "timeout":
      return "ocr was interrupted";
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

function previewText(preview: ParsedPreview): string {
  const lines = [
    `## OCR preview — ${String(preview.reviewableCount)} reviewable file(s)`,
    "",
    `Mode: ${preview.mode ?? "workspace"}${preview.repository ? ` · ${preview.repository}` : ""}`,
    `Files: ${String(preview.totalFiles)} · excluded: ${String(preview.excludedCount)} · +${String(preview.totalInsertions)}/−${String(preview.totalDeletions)}`,
    "",
  ];
  for (const file of preview.files.slice(0, 40)) {
    lines.push(
      `- \`${file.path}\` (${file.status}, +${String(file.insertions)}/−${String(file.deletions)})`,
    );
  }
  if (preview.files.length > 40) lines.push(`- …and ${String(preview.files.length - 40)} more`);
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
      const preview = await performReviewPreview(mctx, params);
      return {
        text: previewText(preview.preview),
        details: { command: preview.command, preview: preview.preview },
        isError: false,
      };
    }
    const outcome = await performReview(mctx, params, { confidence });
    let text = summarizeReview(outcome, {
      scope: scopeLabel(params),
      confidence,
    });
    if (mctx.ui !== undefined && params.interactive === true && outcome.findings.length > 0) {
      await presentFindings(mctx.ui, outcome.findings, {
        cwd: mctx.cwd,
        title: "OCR review findings",
      });
      text += "\n\n_Interactive navigator closed._";
    }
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
      const preview = await performScanPreview(mctx, { ...params, preview: true });
      return {
        text: previewText(preview.preview),
        details: { command: preview.command, preview: preview.preview },
        isError: false,
      };
    }
    const outcome = await performScan(mctx, params, { confidence });
    let text = summarizeReview(outcome, {
      label: "OCR scan",
      scope: scopeLabel(params),
      confidence,
    });
    if (mctx.ui !== undefined && params.interactive === true && outcome.findings.length > 0) {
      await presentFindings(mctx.ui, outcome.findings, {
        cwd: mctx.cwd,
        title: "OCR scan findings",
      });
      text += "\n\n_Interactive navigator closed._";
    }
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
    const scanParams: ScanParams = {
      ...(params.path !== undefined ? { path: params.path } : {}),
      ...(params.repo !== undefined ? { repo: params.repo } : {}),
      ...(params.exclude !== undefined ? { exclude: params.exclude } : {}),
      ...(params.rule !== undefined ? { rule: params.rule } : {}),
      ...(params.output !== undefined ? { output: params.output } : {}),
    };
    const outcome =
      params.scan === true || (params.path !== undefined && params.path.length > 0)
        ? await performScan(mctx, scanParams, { confidence: "all" })
        : await performReview(mctx, params, { confidence: "all" });

    const confidence: ConfidenceFilter = params.includeLowConfidence === true ? "all" : "high";
    const report = await applyFixes(mctx, outcome.allFindings, {
      confidence,
      dryRun: params.dryRun === true,
    });
    const fixable = filterFindings(
      outcome.allFindings.filter(
        (f) => f.suggestionCode !== undefined && f.existingCode !== undefined,
      ),
      confidence,
    );
    let text = summarizeReview(outcome, {
      label: "OCR fix",
      scope: scopeLabel(params),
      confidence,
    });
    text += `\n\n${formatFixReport(report, params.dryRun === true ? "Fix plan (dry run)" : "Fix results")}`;
    if (mctx.ui !== undefined && params.interactive === true && outcome.findings.length > 0) {
      await presentFindings(mctx.ui, outcome.findings, { cwd: mctx.cwd });
      text += "\n\n_Interactive navigator closed._";
    }
    return {
      text,
      details: {
        applied: report.applied.length,
        skipped: report.skipped.length,
        files: report.files,
        fixable: fixable.length,
        dryRun: report.dryRun,
        command: outcome.command,
        sessionId: outcome.sessionId,
      },
      isError: outcome.failed,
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
    const { from, to, commit, ...rest } = params;
    const review: ReviewParams = {
      ...(from !== undefined ? { from } : {}),
      ...(to !== undefined ? { to } : {}),
      ...(commit !== undefined ? { commit } : {}),
      ...(rest.background !== undefined ? { background: rest.background } : {}),
      ...(rest.repo !== undefined ? { repo: rest.repo } : {}),
      ...(rest.exclude !== undefined ? { exclude: rest.exclude } : {}),
      ...(rest.rule !== undefined ? { rule: rest.rule } : {}),
      ...(rest.effort !== undefined ? { effort: rest.effort } : {}),
    };
    const scan: ScanParams = {
      ...(params.path !== undefined ? { path: params.path } : {}),
      ...(params.repo !== undefined ? { repo: params.repo } : {}),
      ...(params.exclude !== undefined ? { exclude: params.exclude } : {}),
      ...(params.rule !== undefined ? { rule: params.rule } : {}),
    };
    const loopParams: LoopParams = {
      mode: params.mode ?? (params.path !== undefined ? "scan" : "review"),
      review,
      scan,
      ...(params.maxRounds !== undefined ? { maxRounds: params.maxRounds } : {}),
      ...(params.stopOnClean !== undefined ? { stopOnClean: params.stopOnClean } : {}),
      ...(params.includeLowConfidence !== undefined
        ? { includeLowConfidence: params.includeLowConfidence }
        : {}),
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
      await presentFindings(mctx.ui, result.findings, { cwd: mctx.cwd });
    }
    return {
      text: lines.join("\n"),
      details: {
        rounds: result.rounds,
        applied: result.applied,
        stoppedBecause: result.stoppedBecause,
        sessionId: result.sessionId,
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
  repo?: string;
  interactive?: boolean;
}

export async function prAction(mctx: ActionContext, params: PrActionParams): Promise<ActionResult> {
  try {
    const detected = await detectPrTool(mctx.host, mctx.cwd);
    if (detected.tool === undefined) {
      throw new OcrError(
        "unsupported",
        detected.message ?? "No PR CLI available.",
        "Install `gh` (GitHub) or `glab` (GitLab) and authenticate it.",
      );
    }
    const pr = await viewPr(mctx.host, mctx.cwd, params.ref, detected.tool);
    if (pr.number === 0) {
      throw new OcrError("parse", `Could not determine the PR/MR number for "${params.ref}".`);
    }
    const refs = await preparePrRefs(mctx.host, mctx.cwd, pr);
    const background = [pr.title, pr.body, params.background ?? ""]
      .filter((s) => s.trim().length > 0)
      .join("\n\n")
      .slice(0, 20_000);
    const outcome = await performReview(
      mctx,
      {
        from: refs.from,
        to: refs.to,
        background,
        ...(params.effort !== undefined ? { effort: params.effort } : {}),
        ...(params.repo !== undefined ? { repo: params.repo } : {}),
      },
      { confidence: params.confidence ?? "high" },
    );
    let postMessage: string | undefined;
    let posted = false;
    if (params.post === true) {
      const result = await postPrReview(mctx.host, mctx.cwd, pr, outcome.findings, async () => {
        if (mctx.ui === undefined) return false;
        return mctx.ui.confirm(
          `Post ${String(outcome.findings.length)} comment(s)?`,
          `${pr.tool === "gh" ? "PR" : "MR"} #${String(pr.number)} "${pr.title}" will receive a review with inline comments.`,
        );
      });
      postMessage = result.message;
      posted = result.posted;
    }
    const summary = summarizeReview(outcome, {
      label: `${pr.tool === "gh" ? "PR" : "MR"} #${String(pr.number)} review`,
      scope: `${refs.from}...${refs.to}`,
      confidence: params.confidence ?? "high",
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
      isError: outcome.failed,
    };
  } catch (error) {
    return actionError(error);
  }
}
