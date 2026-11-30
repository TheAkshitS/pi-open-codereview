/**
 * Presentation and interactive TUI helpers.
 *
 * Everything here works through `ctx.ui` (select/confirm/notify/status/widget),
 * which exists in both command and tool contexts, so no custom pi-tui component
 * is needed to navigate findings.
 */

import { readFile } from "node:fs/promises";
import { severityRank } from "./cli.ts";
import { applyFixes, workspacePath, type FixReport, type ReviewOutcome } from "./modes.ts";
import type { ConfidenceFilter, Finding } from "./types.ts";

export interface UiHost {
  select(title: string, options: string[]): Promise<string | undefined>;
  confirm(title: string, message: string): Promise<boolean>;
  notify(message: string, type?: "info" | "warning" | "error"): void;
  setStatus(key: string, text: string | undefined): void;
  setWidget(key: string, content: string[] | undefined): void;
  setEditorText(text: string): void;
}

const WIDGET_KEY = "ocr-finding";

export function severityBadge(severity: Finding["severity"]): string {
  switch (severity) {
    case "critical":
      return "CRITICAL";
    case "high":
      return "HIGH";
    case "medium":
      return "MEDIUM";
    case "low":
      return "LOW";
    default:
      return "UNKNOWN";
  }
}

export function truncate(text: string, max = 100): string {
  const single = text.replace(/\s+/g, " ").trim();
  return single.length <= max ? single : `${single.slice(0, max - 1)}…`;
}

export function formatDuration(ms: number): string {
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${String(seconds)}s`;
  const minutes = Math.floor(seconds / 60);
  return `${String(minutes)}m ${String(seconds % 60)}s`;
}

function groupCounts(findings: readonly Finding[]): string {
  const counts = new Map<string, number>();
  for (const finding of findings) {
    const key = finding.severity;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return [...counts.entries()]
    .sort(
      (a, b) =>
        severityRank(a[0] as Finding["severity"]) - severityRank(b[0] as Finding["severity"]),
    )
    .map(([severity, count]) => `${String(count)} ${severity}`)
    .join(", ");
}

export interface SummaryOptions {
  label?: string;
  scope?: string;
  confidence?: ConfidenceFilter;
  maxItems?: number;
  /** Token budget the run was given, when one was set. */
  budget?: number;
  /** Reviewer model/provider, when ocr reported it. */
  model?: string;
}

/** Compact markdown summary for the conversation (never raw log noise). */
export function summarizeReview(outcome: ReviewOutcome, opts: SummaryOptions = {}): string {
  const label = opts.label ?? "OCR review";
  const confidence = opts.confidence ?? "high";
  const maxItems = opts.maxItems ?? 10;
  const summary = outcome.parsed.summary;
  const hidden = outcome.allFindings.length - outcome.findings.length;
  const lines: string[] = [];

  const status = outcome.parsed.status;
  const headline =
    outcome.findings.length === 0
      ? `${label}: no ${confidence === "high" ? "high-confidence " : ""}findings`
      : `${label}: ${String(outcome.findings.length)} ${confidence === "high" ? "high-confidence " : ""}finding(s)`;
  lines.push(`## ${headline}`, "");

  const meta: string[] = [];
  if (opts.scope !== undefined) meta.push(`scope: ${opts.scope}`);
  meta.push(`status: ${status}`);
  if (summary !== undefined) {
    meta.push(`${String(summary.filesReviewed)} file(s)`);
    // Show what the bearer of the bill can reconcile: input and output separately.
    const used =
      summary.totalTokens > 0 ? summary.totalTokens : summary.inputTokens + summary.outputTokens;
    if (summary.inputTokens > 0 || summary.outputTokens > 0) {
      meta.push(
        `tokens: ${String(summary.inputTokens)} in / ${String(summary.outputTokens)} out${
          used > 0 ? ` (${String(used)})` : ""
        }`,
      );
    } else if (used > 0) {
      meta.push(`${String(used)} tokens`);
    }
    if (opts.budget !== undefined) {
      meta.push(`budget: ${String(used)}/${String(opts.budget)}`);
    }
    if (summary.budgetExceeded === true) meta.push("⚠ budget reached");
  }
  if (opts.model !== undefined) meta.push(opts.model);
  meta.push(formatDuration(outcome.elapsedMs));
  lines.push(meta.join(" · "), "");

  if (outcome.parsed.message !== undefined) lines.push(`> ${outcome.parsed.message}`, "");

  const shown = outcome.findings.slice(0, maxItems);
  for (const finding of shown) {
    lines.push(
      `- **${severityBadge(finding.severity)}** \`${finding.path}:${String(finding.startLine)}\` — ${truncate(finding.content, 160)}`,
    );
  }
  if (outcome.findings.length > shown.length) {
    lines.push(`- …and ${String(outcome.findings.length - shown.length)} more`);
  }
  if (shown.length > 0) lines.push("");

  if (hidden > 0) {
    lines.push(
      `_${String(hidden)} lower-severity finding(s) hidden by the confidence filter. Use \`--confidence all\` to include them._`,
      "",
    );
  }
  if (outcome.parsed.warnings.length > 0) {
    lines.push(
      `_${String(outcome.parsed.warnings.length)} ocr warning(s); see details for the full list._`,
      "",
    );
  }
  if (outcome.sessionId !== undefined) {
    lines.push(
      `Session: \`${outcome.sessionId}\` (resume with \`--resume ${outcome.sessionId}\`)`,
      "",
    );
  }
  if (outcome.outputFile !== undefined) lines.push(`Full JSON: \`${outcome.outputFile}\``);
  if (summary !== undefined && summary.budgetExceeded === true) {
    lines.push("", "_Token budget was reached; the review may be incomplete._");
  }
  return lines.join("\n").trim();
}

export function findingDetail(finding: Finding): string[] {
  const lines = [
    `${severityBadge(finding.severity)}${finding.category ? ` · ${finding.category}` : ""} · ${finding.path}:${String(finding.startLine)}${finding.endLine !== finding.startLine ? `-${String(finding.endLine)}` : ""}`,
    "",
    finding.content,
  ];
  if (finding.thinking !== undefined) lines.push("", `Why: ${finding.thinking}`);
  if (finding.existingCode !== undefined) {
    lines.push("", "Current code:", "```", finding.existingCode, "```");
  }
  if (finding.suggestionCode !== undefined) {
    lines.push("", "Suggested code:", "```", finding.suggestionCode, "```");
  } else {
    lines.push("", "_No machine-applicable suggestion; fix manually._");
  }
  return lines;
}

/** Read a window of the file around a line, with line numbers. */
export async function readCodeContext(
  cwd: string,
  relPath: string,
  line: number,
  radius = 6,
): Promise<string[]> {
  const abs = workspacePath(cwd, relPath);
  if (abs === undefined) return [`(outside the workspace: ${relPath})`];
  const text = await readFile(abs, "utf8").catch(() => undefined);
  if (text === undefined) return [`(could not read ${relPath})`];
  const all = text.split("\n");
  const start = Math.max(1, line - radius);
  const end = Math.min(all.length, line + radius);
  const out: string[] = [];
  for (let i = start; i <= end; i++) {
    const marker = i === line ? ">" : " ";
    out.push(`${marker}${String(i).padStart(5, " ")} | ${all[i - 1] ?? ""}`);
  }
  return out;
}

export function formatFixReport(report: FixReport, title = "OCR fix"): string {
  const failedCount = report.failed.length;
  const lines = [
    `### ${title}`,
    "",
    `Applied ${String(report.applied.length)} · skipped ${String(report.skipped.length)}${
      failedCount > 0 ? ` · failed ${String(failedCount)}` : ""
    } · ${String(report.files.length)} file(s)${report.dryRun ? " (dry run)" : ""}`,
  ];
  for (const item of report.applied) {
    lines.push(
      `- ✅ \`${item.finding.path}:${String(item.finding.startLine)}\` — ${truncate(item.finding.content, 90)}`,
    );
  }
  for (const item of report.skipped) {
    lines.push(
      `- ⏭️ \`${item.finding.path}:${String(item.finding.startLine)}\` — ${item.reason ?? "skipped"}`,
    );
  }
  for (const failure of report.failed) {
    lines.push(`- ❌ \`${failure.path}\` — ${failure.reason}`);
  }
  return lines.join("\n");
}

const FIX_ALL = "⚠ Fix all fixable findings";
const FIX_ONE = "🔧 Fix this finding";
const SHOW_CODE = "📄 Show code context";
const JUMP = "↗ Pre-fill editor with path:line";
const BACK = "← Back";
const DONE = "Done";

export interface PresentOptions {
  title?: string;
  cwd: string;
  /** Root the findings' paths are relative to; defaults to `cwd` (e.g. `--repo`). */
  workspace?: string;
  onFix?: (findings: Finding[]) => Promise<FixReport>;
}

/**
 * Interactive findings navigator. Returns when the user exits; safe to call
 * from a tool or command handler. Uses plain `ctx.ui` dialogs so it works in
 * every pi frontend that supports dialogs.
 */
export async function presentFindings(
  ui: UiHost,
  findings: readonly Finding[],
  opts: PresentOptions,
): Promise<void> {
  if (findings.length === 0) {
    ui.notify("Open Code Review: no findings to inspect.", "info");
    return;
  }
  const fix =
    opts.onFix ??
    ((batch: Finding[]) =>
      applyFixes({ cwd: opts.cwd }, batch, {
        confidence: "all",
        workspace: opts.workspace,
      }));

  /** Apply a batch and report what actually happened. */
  const runFix = async (batch: Finding[]): Promise<string | undefined> => {
    try {
      const report = await fix(batch);
      const applied = report.applied.length;
      ui.notify(
        applied === 0 ? "No fixes were applied." : `Applied ${String(applied)} fix(es).`,
        applied === 0 ? "warning" : "info",
      );
      return formatFixReport(report);
    } catch (error) {
      ui.notify(
        `OCR fix failed: ${error instanceof Error ? error.message : String(error)}`,
        "error",
      );
      return undefined;
    }
  };

  const ordered = [...findings].sort((a, b) => {
    const bySeverity = severityRank(a.severity) - severityRank(b.severity);
    if (bySeverity !== 0) return bySeverity;
    const byPath = a.path.localeCompare(b.path);
    return byPath !== 0 ? byPath : a.startLine - b.startLine;
  });
  const labels = ordered.map(
    (finding, index) =>
      `${String(index + 1)}. ${severityBadge(finding.severity)} ${finding.path}:${String(finding.startLine)} — ${truncate(finding.content, 70)}`,
  );
  const fixable = ordered.filter(
    (f) => f.suggestionCode !== undefined && f.existingCode !== undefined,
  );
  const options = [...labels, ...(fixable.length > 0 ? [FIX_ALL] : []), DONE];

  ui.setStatus("ocr", `OCR: ${String(ordered.length)} finding(s)`);
  try {
    for (;;) {
      const choice = await ui.select(
        `${opts.title ?? "OCR findings"} (${groupCounts(ordered)})`,
        options,
      );
      if (choice === undefined || choice === DONE) return;
      if (choice === FIX_ALL) {
        const approved = await ui.confirm(
          "Fix findings",
          `Apply the proposed replacement for ${String(fixable.length)} finding(s)?`,
        );
        if (!approved) continue;
        const message = await runFix(fixable);
        if (message !== undefined) {
          ui.setWidget(WIDGET_KEY, message.split("\n"));
          await ui.select("Fix result — press Enter to continue", [BACK]);
        }
        ui.setWidget(WIDGET_KEY, undefined);
        continue;
      }

      const index = labels.indexOf(choice);
      const finding = ordered[index];
      if (finding === undefined) continue;

      ui.setWidget(WIDGET_KEY, findingDetail(finding));
      for (;;) {
        const fixableHere =
          finding.suggestionCode !== undefined && finding.existingCode !== undefined;
        const action = await ui.select(`${finding.path}:${String(finding.startLine)}`, [
          SHOW_CODE,
          JUMP,
          ...(fixableHere ? [FIX_ONE] : []),
          BACK,
        ]);
        if (action === undefined || action === BACK) break;
        if (action === SHOW_CODE) {
          const context = await readCodeContext(
            opts.workspace ?? opts.cwd,
            finding.path,
            finding.startLine,
          );
          ui.setWidget(WIDGET_KEY, [...findingDetail(finding), "", "Code context:", ...context]);
          continue;
        }
        if (action === JUMP) {
          ui.setEditorText(`${finding.path}:${String(finding.startLine)}`);
          ui.notify(`Editor pre-filled with ${finding.path}:${String(finding.startLine)}`, "info");
          continue;
        }
        if (action === FIX_ONE) {
          const approved = await ui.confirm("Apply fix", truncate(finding.content, 300));
          if (!approved) continue;
          const message = await runFix([finding]);
          if (message !== undefined) {
            ui.setWidget(WIDGET_KEY, message.split("\n"));
            await ui.select("Fix result — press Enter to continue", [BACK]);
          }
        }
      }
      ui.setWidget(WIDGET_KEY, undefined);
    }
  } finally {
    ui.setWidget(WIDGET_KEY, undefined);
    ui.setStatus("ocr", undefined);
  }
}
