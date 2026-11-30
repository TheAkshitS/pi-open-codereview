/**
 * Machine and file exporters. Pure functions over normalized findings: no IO,
 * no pi types, so they can be tested and reused by a future headless surface.
 */

import { sortFindings } from "./cli.ts";
import type { Finding, ReviewSummary, Severity } from "./types.ts";

const SARIF_LEVEL: Record<Severity, "error" | "warning" | "note"> = {
  critical: "error",
  high: "error",
  medium: "warning",
  low: "note",
  unknown: "note",
};

export interface SarifOptions {
  /** Driver name shown by code-scanning viewers. */
  tool?: string;
  /** Version string reported by the wrapped engine, when known. */
  version?: string;
}

interface SarifRule {
  id: string;
  name: string;
  shortDescription: { text: string };
  defaultConfiguration: { level: "error" | "warning" | "note" };
}

interface SarifResult {
  ruleId: string;
  ruleIndex: number;
  level: "error" | "warning" | "note";
  message: { text: string };
  locations: {
    physicalLocation: {
      artifactLocation: { uri: string };
      region: { startLine: number; endLine: number };
    };
  }[];
}

export interface SarifLog {
  $schema: string;
  version: "2.1.0";
  runs: {
    tool: {
      driver: { name: string; version?: string; informationUri?: string; rules: SarifRule[] };
    };
    results: SarifResult[];
  }[];
}

function ruleId(finding: Finding): string {
  const scope = finding.category?.trim();
  return scope !== undefined && scope.length > 0
    ? `ocr/${slug(scope)}`
    : `ocr/${slug(finding.severity)}`;
}

function slug(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-|-$/gu, "");
}

/** Build a SARIF 2.1.0 log that GitHub code scanning and VS Code can read. */
export function toSarif(findings: readonly Finding[], opts: SarifOptions = {}): SarifLog {
  const ordered = sortFindings(findings).filter((finding) => finding.path.length > 0);
  const rules = new Map<string, SarifRule>();
  const results: SarifResult[] = [];

  for (const finding of ordered) {
    const id = ruleId(finding);
    if (!rules.has(id)) {
      rules.set(id, {
        id,
        name: finding.category ?? finding.severity,
        shortDescription: { text: finding.category ?? `${finding.severity} finding` },
        defaultConfiguration: { level: SARIF_LEVEL[finding.severity] },
      });
    }
    const ruleList = [...rules.keys()];
    results.push({
      ruleId: id,
      ruleIndex: ruleList.indexOf(id),
      level: SARIF_LEVEL[finding.severity],
      message: { text: finding.content },
      locations: [
        {
          physicalLocation: {
            artifactLocation: { uri: finding.path.replace(/\\/gu, "/") },
            region: {
              startLine: Math.max(1, finding.startLine),
              endLine: Math.max(1, finding.startLine, finding.endLine),
            },
          },
        },
      ],
    });
  }

  return {
    $schema: "https://json.schemastore.org/sarif-2.1.0.json",
    version: "2.1.0",
    runs: [
      {
        tool: {
          driver: {
            name: opts.tool ?? "ocr",
            ...(opts.version !== undefined ? { version: opts.version } : {}),
            informationUri: "https://open-codereview.ai/",
            rules: [...rules.values()],
          },
        },
        results,
      },
    ],
  };
}

export function sarifJson(findings: readonly Finding[], opts: SarifOptions = {}): string {
  return `${JSON.stringify(toSarif(findings, opts), null, 2)}\n`;
}

export interface MarkdownOptions {
  title?: string;
  /** Scope label, e.g. `main...HEAD`. */
  scope?: string;
  summary?: ReviewSummary;
  confidence?: string;
  /** Repository root label; paths are already relative to it. */
  repo?: string;
}

function badge(severity: Severity): string {
  switch (severity) {
    case "critical":
      return "**CRITICAL**";
    case "high":
      return "**HIGH**";
    case "medium":
      return "**MEDIUM**";
    case "low":
      return "**LOW**";
    default:
      return "**INFO**";
  }
}

/**
 * The same severity-ranked shape shown in chat, as a standalone file for a PR
 * description, an issue, or a CI artifact. No timestamps: a report should be
 * stable for a given diff.
 */
export function toMarkdown(findings: readonly Finding[], opts: MarkdownOptions = {}): string {
  const title = opts.title ?? "Open Code Review";
  const ordered = sortFindings(findings);
  const meta: string[] = [];
  if (opts.scope !== undefined) meta.push(`scope: ${opts.scope}`);
  if (opts.confidence !== undefined) meta.push(`confidence: ${opts.confidence}`);
  if (opts.summary !== undefined) {
    meta.push(`${String(opts.summary.filesReviewed)} file(s)`);
    if (opts.summary.totalTokens > 0) meta.push(`${String(opts.summary.totalTokens)} tokens`);
  }
  if (opts.repo !== undefined) meta.push(`repo: ${opts.repo}`);

  const lines = [`# ${title}`, ""];
  if (meta.length > 0) lines.push(meta.join(" · "), "");
  if (ordered.length === 0) {
    lines.push("No findings matched the confidence filter. ✅");
    return `${lines.join("\n")}\n`;
  }
  lines.push(`${String(ordered.length)} finding(s).`, "");

  for (const finding of ordered) {
    const category = finding.category !== undefined ? ` (${finding.category})` : "";
    lines.push(
      `## ${badge(finding.severity)}${category} \`${finding.path}:${String(finding.startLine)}\``,
      "",
      finding.content,
      "",
    );
    if (finding.existingCode !== undefined) {
      lines.push("```diff", "--- current", finding.existingCode, "```", "");
    }
    if (finding.suggestionCode !== undefined) {
      lines.push("```suggestion", finding.suggestionCode, "```", "");
    }
  }
  return `${lines.join("\n")}\n`;
}
