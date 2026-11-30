/**
 * Shared domain types for the Open Code Review (ocr) pi extension.
 *
 * Field names mirror `ocr`'s v1.14.x JSON output (snake_case) after
 * normalisation, so callers never deal with snake/camel variance.
 */

/** JSON value, used at parse boundaries instead of `unknown`. */
export type JsonValue =
  | null
  | boolean
  | number
  | string
  | JsonValue[]
  | { [key: string]: JsonValue };

export type Severity = "critical" | "high" | "medium" | "low" | "unknown";

export type ConfidenceFilter = "high" | "all";

export type Effort = "low" | "medium" | "high";

export interface Finding {
  path: string;
  content: string;
  severity: Severity;
  category?: string;
  startLine: number;
  endLine: number;
  suggestionCode?: string;
  existingCode?: string;
  thinking?: string;
}

export interface ReviewSummary {
  filesReviewed: number;
  comments: number;
  totalTokens: number;
  inputTokens: number;
  outputTokens: number;
  elapsed?: string;
  budgetExceeded?: boolean;
}

export interface OcrWarning {
  type: string;
  file: string;
  message: string;
}

export interface PreviewFile {
  path: string;
  status: string;
  insertions: number;
  deletions: number;
  willReview?: boolean;
}

export interface ParsedPreview {
  files: PreviewFile[];
  totalFiles: number;
  reviewableCount: number;
  excludedCount: number;
  totalInsertions: number;
  totalDeletions: number;
  repository?: string;
  mode?: string;
}

export interface ParsedReview {
  status: string;
  reviewStatus?: string;
  message?: string;
  sessionId?: string;
  summary?: ReviewSummary;
  warnings: OcrWarning[];
  findings: Finding[];
  raw: Record<string, unknown>;
}

export interface RuleGroup {
  groupId: number;
  source: string;
  pattern: string;
  files: string[];
  rule: string;
}

/** One resolved rule bucket after grouping identical rule bodies. */
export interface MergedRules {
  rule: string;
  files: string[];
  sources: string[];
  patterns: string[];
}

export interface RunResult {
  ok: boolean;
  code: number | null;
  stdout: string;
  stderr: string;
  args: string[];
  sessionId?: string;
  truncated: boolean;
  killed: boolean;
  /** True when the caller's abort signal stopped the run (not a timeout). */
  cancelled?: boolean;
  durationMs: number;
}

export interface ExecResultLike {
  stdout: string;
  stderr: string;
  code: number | null;
  killed?: boolean;
  truncated?: boolean;
}

/** Options accepted by both host command runners. */
export interface ExecOptions {
  cwd?: string;
  signal?: AbortSignal;
  timeout?: number;
  maxBuffer?: number;
}

/** Options for the streaming runner: the shared bag plus a stderr line sink. */
export interface StreamOptions extends ExecOptions {
  onStderrLine?: (line: string) => void;
}

/** Minimal surface of `pi` used by the CLI layer, so tests can fake it. */
export interface ExecHost {
  exec(command: string, args: string[], options?: ExecOptions): Promise<ExecResultLike>;
  /**
   * Optional streaming variant. Without it, long runs stay silent until they exit.
   * Tests fake `exec` only, so the buffered path stays covered.
   */
  stream?(command: string, args: string[], options?: StreamOptions): Promise<ExecResultLike>;
}

export type OcrErrorKind =
  | "missing-binary"
  | "missing-git"
  | "exit"
  | "timeout"
  | "cancelled"
  | "parse"
  | "input"
  | "unsupported";

export class OcrError extends Error {
  readonly kind: OcrErrorKind;
  readonly hint?: string;

  constructor(kind: OcrErrorKind, message: string, hint?: string) {
    super(message);
    this.name = "OcrError";
    this.kind = kind;
    this.hint = hint;
  }
}
