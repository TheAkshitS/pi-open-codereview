/**
 * pi extension entry point: registers tools, commands and the `/ocr` router.
 *
 * Load with `pi -e ./src/index.ts`, or install the package (see README).
 */

import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionToolContext,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { Static } from "typebox";
import {
  DELEGATE_FLAGS,
  CONFIG_FLAGS,
  FIX_FLAGS,
  LOOP_FLAGS,
  PR_FLAGS,
  REVIEW_FLAGS,
  RULES_FLAGS,
  SCAN_FLAGS,
  VIEWER_FLAGS,
  boolFlag,
  inferSubcommand,
  numberFlag,
  parseFlags,
  stringFlag,
  tokenize,
  type FlagTable,
  type ParsedFlags,
} from "./args.ts";
import {
  INSTALL_PACKAGE,
  assertSafePath,
  ocrBin,
  probeGit,
  probeOcr,
  type DelegateParams,
  type ReviewParams,
  type ScanParams,
} from "./cli.ts";
import {
  configAction,
  delegateAction,
  fixAction,
  loopAction,
  prAction,
  reviewAction,
  rulesAction,
  scanAction,
  viewerAction,
  type ActionContext,
} from "./actions.ts";
import type { ConfidenceFilter } from "./types.ts";

/* -------------------------------------------------------------------------- */
/* Shared helpers                                                             */
/* -------------------------------------------------------------------------- */

const INSTALL_HINT = `Install it with \`npm i -g ${INSTALL_PACKAGE}\` (or \`pnpm add -g ${INSTALL_PACKAGE}\`), then retry.`;

interface ToolReturn {
  content: { type: "text"; text: string }[];
  details: Record<string, unknown>;
  isError: boolean;
}

function result(text: string, details: Record<string, unknown> = {}, isError = false): ToolReturn {
  return { content: [{ type: "text", text }], details, isError };
}

function confidenceOf(params: { confidence?: ConfidenceFilter | undefined }): ConfidenceFilter {
  return params.confidence ?? "high";
}

function progressTo(
  pi: ExtensionAPI,
  ctx: ExtensionToolContext,
  signal: AbortSignal | undefined,
): ActionContext {
  return {
    host: pi,
    cwd: ctx.cwd,
    ui: ctx.ui,
    ...(signal !== undefined ? { signal } : {}),
    onProgress: (message: string) => ctx.ui.setStatus("ocr", message),
  };
}

async function commandContext(
  pi: ExtensionAPI,
  ctx: ExtensionCommandContext,
): Promise<ActionContext> {
  return {
    host: pi,
    cwd: ctx.cwd,
    ui: ctx.ui,
    onProgress: (message: string) => ctx.ui.setStatus("ocr", message),
  };
}

function emit(pi: ExtensionAPI, text: string, details: Record<string, unknown> = {}): void {
  pi.sendMessage(
    { customType: "open-codereview", content: text, display: true, details },
    { triggerTurn: false },
  );
}

/** Probe ocr/git and offer an explicit install for `ocr` (commands only). */
async function ensureToolchain(
  pi: ExtensionAPI,
  ctx: ExtensionCommandContext,
  needGit: boolean,
): Promise<string | undefined> {
  let ocr = await probeOcr(pi, ctx.cwd);
  if (!ocr.available) {
    const approved = await ctx.ui.confirm(
      "Install Open Code Review?",
      `The \`${ocrBin()}\` binary was not found. Run \`npm i -g ${INSTALL_PACKAGE}\` now?`,
    );
    if (!approved) return `The \`ocr\` binary is required. ${INSTALL_HINT}`;
    ctx.ui.setStatus("ocr", "Installing Open Code Review…");
    try {
      const install = await pi.exec("npm", ["i", "-g", INSTALL_PACKAGE], {
        cwd: ctx.cwd,
        timeout: 5 * 60_000,
        maxBuffer: 8 * 1024 * 1024,
      });
      if ((install.code ?? 0) !== 0) {
        return `Install failed (exit ${String(install.code)}): ${(install.stderr || install.stdout).slice(-800)}`;
      }
    } catch (error) {
      return `Install failed: ${error instanceof Error ? error.message : String(error)}. ${INSTALL_HINT}`;
    } finally {
      ctx.ui.setStatus("ocr", undefined);
    }
    ocr = await probeOcr(pi, ctx.cwd);
    if (!ocr.available) return `Install finished but \`ocr\` still cannot run: ${ocr.message ?? "unknown error"}. ${INSTALL_HINT}`;
  }

  if (needGit) {
    const git = await probeGit(pi, ctx.cwd);
    if (!git.available) return `git is required for this workflow. ${git.message ?? ""}`;
    if (git.supported !== true) return `git >= 2.41 is required. ${git.message ?? ""}`;
  }
  return undefined;
}

/* -------------------------------------------------------------------------- */
/* Parameter schemas                                                          */
/* -------------------------------------------------------------------------- */

const Confidence = Type.Optional(
  Type.Union([Type.Literal("high"), Type.Literal("all")], {
    description: "Finding severity filter. high = critical+high (default), all = every severity.",
  }),
);

const Effort = Type.Optional(
  Type.Union([Type.Literal("low"), Type.Literal("medium"), Type.Literal("high")], {
    description: "Review effort preset (low/medium/high rounds).",
  }),
);

const ReviewSchema = Type.Object({
  from: Type.Optional(Type.String({ description: "Base ref, e.g. main or origin/main." })),
  to: Type.Optional(Type.String({ description: "Head ref; defaults to the working tree, or HEAD with from." })),
  commit: Type.Optional(Type.String({ description: "Review one commit against its parent, e.g. HEAD~1 or a SHA." })),
  background: Type.Optional(Type.String({ description: "Business/requirement context for the review." })),
  backgroundFile: Type.Optional(Type.String({ description: "File containing business context (-b equivalent)." })),
  repo: Type.Optional(Type.String({ description: "Repository root (defaults to cwd)." })),
  concurrency: Type.Optional(Type.Number({ description: "Max concurrent review subtasks (1-64)." })),
  timeout: Type.Optional(Type.Number({ description: "Per-run ocr timeout in minutes (1-1440)." })),
  effort: Effort,
  model: Type.Optional(Type.String({ description: "Override the ocr model for this run." })),
  provider: Type.Optional(Type.String({ description: "Override the ocr provider for this run." })),
  exclude: Type.Optional(Type.String({ description: "Comma-separated gitignore-style excludes." })),
  resume: Type.Optional(Type.String({ description: "Resume a previous ocr session id." })),
  rule: Type.Optional(Type.String({ description: "Path to a rule JSON file (highest precedence)." })),
  analysis: Type.Optional(Type.Boolean({ description: "Add behaviour/impact/maintainer-decision analysis." })),
  preview: Type.Optional(Type.Boolean({ description: "List reviewable files only; no LLM call." })),
  confidence: Confidence,
  output: Type.Optional(Type.String({ description: "Keep the full JSON result at this path." })),
  interactive: Type.Optional(Type.Boolean({ description: "Open the findings navigator after the review." })),
});

const DelegateSchema = Type.Object({
  from: Type.Optional(Type.String({ description: "Base ref." })),
  to: Type.Optional(Type.String({ description: "Head ref." })),
  commit: Type.Optional(Type.String({ description: "Single commit to review." })),
  background: Type.Optional(Type.String({ description: "Requirement/business context." })),
  repo: Type.Optional(Type.String({ description: "Repository root." })),
  exclude: Type.Optional(Type.String({ description: "Comma-separated excludes." })),
  rule: Type.Optional(Type.String({ description: "Rule file path." })),
  maxGitProcs: Type.Optional(Type.Number({ description: "Max concurrent git subprocesses." })),
  confidence: Confidence,
});

const ScanSchema = Type.Object({
  path: Type.Optional(Type.String({ description: "Comma-separated repo-relative files/directories to scan." })),
  repo: Type.Optional(Type.String({ description: "Repository root." })),
  background: Type.Optional(Type.String({ description: "Requirement/business context." })),
  concurrency: Type.Optional(Type.Number({ description: "Max concurrent scan subtasks (1-64)." })),
  timeout: Type.Optional(Type.Number({ description: "Per-run timeout in minutes." })),
  model: Type.Optional(Type.String({ description: "Override model for this run." })),
  provider: Type.Optional(Type.String({ description: "Override provider for this run." })),
  exclude: Type.Optional(Type.String({ description: "Comma-separated excludes." })),
  resume: Type.Optional(Type.String({ description: "Resume a previous scan session id." })),
  rule: Type.Optional(Type.String({ description: "Rule file path." })),
  preview: Type.Optional(Type.Boolean({ description: "List files that would be scanned; no LLM call." })),
  noPlan: Type.Optional(Type.Boolean({ description: "Skip the per-file PLAN_TASK pre-pass." })),
  confidence: Confidence,
  output: Type.Optional(Type.String({ description: "Keep the full JSON result at this path." })),
  interactive: Type.Optional(Type.Boolean({ description: "Open the findings navigator." })),
});

const FixSchema = Type.Object({
  from: Type.Optional(Type.String({ description: "Base ref for the review scope." })),
  to: Type.Optional(Type.String({ description: "Head ref." })),
  commit: Type.Optional(Type.String({ description: "Single commit scope." })),
  background: Type.Optional(Type.String({ description: "Requirement context." })),
  repo: Type.Optional(Type.String({ description: "Repository root." })),
  exclude: Type.Optional(Type.String({ description: "Comma-separated excludes." })),
  rule: Type.Optional(Type.String({ description: "Rule file path." })),
  path: Type.Optional(Type.String({ description: "Scan these files instead of reviewing a diff." })),
  scan: Type.Optional(Type.Boolean({ description: "Use a full-file scan as the finding source." })),
  confidence: Confidence,
  includeLowConfidence: Type.Optional(Type.Boolean({ description: "Also apply medium/low findings (default false)." })),
  dryRun: Type.Optional(Type.Boolean({ description: "Report edits without writing files." })),
  output: Type.Optional(Type.String({ description: "Keep the full JSON result at this path." })),
  interactive: Type.Optional(Type.Boolean({ description: "Open the findings navigator." })),
});

const LoopSchema = Type.Object({
  from: Type.Optional(Type.String({ description: "Base ref." })),
  to: Type.Optional(Type.String({ description: "Head ref." })),
  commit: Type.Optional(Type.String({ description: "Single commit scope." })),
  background: Type.Optional(Type.String({ description: "Requirement context." })),
  repo: Type.Optional(Type.String({ description: "Repository root." })),
  exclude: Type.Optional(Type.String({ description: "Comma-separated excludes." })),
  rule: Type.Optional(Type.String({ description: "Rule file path." })),
  mode: Type.Optional(
    Type.Union([Type.Literal("review"), Type.Literal("scan")], {
      description: "Finding source for each round (default review, or scan when path is set).",
    }),
  ),
  path: Type.Optional(Type.String({ description: "Scan target when mode=scan." })),
  effort: Effort,
  maxRounds: Type.Optional(Type.Number({ description: "Maximum rounds 1-5 (default 3)." })),
  stopOnClean: Type.Optional(Type.Boolean({ description: "Stop as soon as a round is clean (default true)." })),
  includeLowConfidence: Type.Optional(Type.Boolean({ description: "Also fix medium/low findings." })),
  confidence: Confidence,
  output: Type.Optional(Type.String({ description: "Keep the final JSON result at this path." })),
  interactive: Type.Optional(Type.Boolean({ description: "Open the findings navigator at the end." })),
});

const ViewerSchema = Type.Object({
  addr: Type.Optional(Type.String({ description: "Listen address, e.g. localhost:5483." })),
  open: Type.Optional(
    Type.Union([Type.Literal("auto"), Type.Literal("always"), Type.Literal("never")], {
      description: "Open the browser: auto/always/never (default never, we return the URL).",
    }),
  ),
});

const ConfigSchema = Type.Object({
  action: Type.Optional(
    Type.Union([Type.Literal("show"), Type.Literal("set"), Type.Literal("unset"), Type.Literal("test")], {
      description: "show config (redacted), set a key, unset a key, or run `ocr llm test`.",
    }),
  ),
  key: Type.Optional(Type.String({ description: "Config key, e.g. provider, model, providers.openai.url." })),
  value: Type.Optional(Type.String({ description: "Value for the key." })),
  reveal: Type.Optional(Type.Boolean({ description: "Show secrets unredacted (show action)." })),
});

const RulesSchema = Type.Object({
  action: Type.Optional(
    Type.Union([Type.Literal("check"), Type.Literal("scaffold")], {
      description: "check = show effective rules; scaffold = create/update .opencodereview/rule.json.",
    }),
  ),
  paths: Type.Optional(Type.Array(Type.String(), { description: "Files to resolve rules for (check)." })),
  repo: Type.Optional(Type.String({ description: "Repository root." })),
  rule: Type.Optional(Type.String({ description: "Explicit rule file (highest precedence)." })),
  scope: Type.Optional(
    Type.Union([Type.Literal("project"), Type.Literal("global")], {
      description: "Where scaffold writes the rule file.",
    }),
  ),
  overwrite: Type.Optional(Type.Boolean({ description: "Replace an existing rule file when scaffolding." })),
});

const PrSchema = Type.Object({
  ref: Type.String({ description: "PR/MR number or URL." }),
  post: Type.Optional(Type.Boolean({ description: "Post the review after an explicit confirmation dialog." })),
  confidence: Confidence,
  effort: Effort,
  background: Type.Optional(Type.String({ description: "Extra context added to the PR title/body." })),
  repo: Type.Optional(Type.String({ description: "Repository root." })),
  interactive: Type.Optional(Type.Boolean({ description: "Open the findings navigator." })),
});

type ReviewArgs = Static<typeof ReviewSchema>;
type DelegateArgs = Static<typeof DelegateSchema>;
type ScanArgs = Static<typeof ScanSchema>;
type FixArgs = Static<typeof FixSchema>;
type LoopArgs = Static<typeof LoopSchema>;
type ViewerArgs = Static<typeof ViewerSchema>;
type ConfigArgs = Static<typeof ConfigSchema>;
type RulesArgs = Static<typeof RulesSchema>;
type PrArgs = Static<typeof PrSchema>;

/* -------------------------------------------------------------------------- */
/* Extension                                                                  */
/* -------------------------------------------------------------------------- */

export default function openCodeReviewExtension(pi: ExtensionAPI): void {
  /* ------------------------------- tools -------------------------------- */

  pi.registerTool({
    name: "ocr_review",
    label: "Open Code Review",
    description:
      "Run Open Code Review (ocr) on workspace changes, a ref range or a single commit. Returns a concise severity-ranked summary plus structured findings. Use preview:true for a no-LLM file list.",
    parameters: ReviewSchema,
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const args = params as ReviewArgs;
      const probe = await probeOcr(pi, ctx.cwd);
      if (!probe.available) return result(`ocr is not installed or not runnable. ${INSTALL_HINT}`, { probe }, true);
      const outcome = await reviewAction(progressTo(pi, ctx, signal), {
        ...args,
        confidence: confidenceOf(args),
      });
      ctx.ui.setStatus("ocr", undefined);
      return result(outcome.text, outcome.details, outcome.isError);
    },
  });

  pi.registerTool({
    name: "ocr_delegate",
    label: "Open Code Review (delegate)",
    description:
      "Delegation mode: use ocr's deterministic file discovery, diff/range resolution and rule resolution, then review with THIS session's model. No separate ocr model or API key is needed. Returns a review packet to analyse.",
    parameters: DelegateSchema,
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const args = params as DelegateArgs;
      const probe = await probeOcr(pi, ctx.cwd);
      if (!probe.available) return result(`ocr is not installed or not runnable. ${INSTALL_HINT}`, { probe }, true);
      const outcome = await delegateAction(progressTo(pi, ctx, signal), {
        ...args,
        confidence: confidenceOf(args),
      });
      ctx.ui.setStatus("ocr", undefined);
      return result(outcome.text, outcome.details, outcome.isError);
    },
  });

  pi.registerTool({
    name: "ocr_scan",
    label: "Open Code Review (scan)",
    description:
      "Scan whole files (no diff required) with Open Code Review. Supports path scoping, effort-free full-repo scans, excludes and JSON output.",
    parameters: ScanSchema,
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const args = params as ScanArgs;
      const probe = await probeOcr(pi, ctx.cwd);
      if (!probe.available) return result(`ocr is not installed or not runnable. ${INSTALL_HINT}`, { probe }, true);
      const outcome = await scanAction(progressTo(pi, ctx, signal), {
        ...args,
        confidence: confidenceOf(args),
      });
      ctx.ui.setStatus("ocr", undefined);
      return result(outcome.text, outcome.details, outcome.isError);
    },
  });

  pi.registerTool({
    name: "ocr_fix",
    label: "Open Code Review (fix)",
    description:
      "Review or scan, then apply ocr's proposed replacements in the workspace. High/critical findings only by default; ambiguous or missing `existing_code` matches are skipped and reported.",
    parameters: FixSchema,
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const args = params as FixArgs;
      const probe = await probeOcr(pi, ctx.cwd);
      if (!probe.available) return result(`ocr is not installed or not runnable. ${INSTALL_HINT}`, { probe }, true);
      const outcome = await fixAction(progressTo(pi, ctx, signal), { ...args, confidence: confidenceOf(args) });
      ctx.ui.setStatus("ocr", undefined);
      return result(outcome.text, outcome.details, outcome.isError);
    },
  });

  pi.registerTool({
    name: "ocr_loop",
    label: "Open Code Review (loop)",
    description:
      "Adversarial fix-and-re-review loop: review/scan, apply high-confidence fixes, re-review, and verify previous findings are resolved with no regressions. Max 5 rounds.",
    parameters: LoopSchema,
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const args = params as LoopArgs;
      const probe = await probeOcr(pi, ctx.cwd);
      if (!probe.available) return result(`ocr is not installed or not runnable. ${INSTALL_HINT}`, { probe }, true);
      const outcome = await loopAction(progressTo(pi, ctx, signal), { ...args, confidence: confidenceOf(args) });
      ctx.ui.setStatus("ocr", undefined);
      return result(outcome.text, outcome.details, outcome.isError);
    },
  });

  pi.registerTool({
    name: "ocr_viewer",
    label: "Open Code Review (viewer)",
    description:
      "Start `ocr viewer` (session-history WebUI) detached and return its local URL, PID and log path.",
    parameters: ViewerSchema,
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const args = params as ViewerArgs;
      const probe = await probeOcr(pi, ctx.cwd);
      if (!probe.available) return result(`ocr is not installed or not runnable. ${INSTALL_HINT}`, { probe }, true);
      const outcome = await viewerAction({ host: pi, cwd: ctx.cwd, ui: ctx.ui }, args);
      return result(outcome.text, outcome.details, outcome.isError);
    },
  });

  pi.registerTool({
    name: "ocr_config",
    label: "Open Code Review (config)",
    description:
      "Inspect (redacted) or change ocr configuration and verify LLM connectivity with `ocr llm test`. Secret values are never echoed back.",
    parameters: ConfigSchema,
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const args = params as ConfigArgs;
      const outcome = await configAction({ host: pi, cwd: ctx.cwd, ui: ctx.ui }, args);
      return result(outcome.text, outcome.details, outcome.isError);
    },
  });

  pi.registerTool({
    name: "ocr_rules",
    label: "Open Code Review (rules)",
    description:
      "Resolve which review rule applies to files (precedence: --rule → project .opencodereview/rule.json → global → built-ins), or scaffold `.opencodereview/rule.json`.",
    parameters: RulesSchema,
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const args = params as RulesArgs;
      const probe = await probeOcr(pi, ctx.cwd);
      if (!probe.available) return result(`ocr is not installed or not runnable. ${INSTALL_HINT}`, { probe }, true);
      const outcome = await rulesAction({ host: pi, cwd: ctx.cwd, ui: ctx.ui }, args);
      return result(outcome.text, outcome.details, outcome.isError);
    },
  });

  pi.registerTool({
    name: "ocr_pr",
    label: "Open Code Review (PR/MR)",
    description:
      "Review a GitHub PR or GitLab MR: resolve refs with gh/glab, run ocr on base…head with the PR title/body as context, format line-level comments, and post only after explicit confirmation.",
    parameters: PrSchema,
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const args = params as PrArgs;
      const probe = await probeOcr(pi, ctx.cwd);
      if (!probe.available) return result(`ocr is not installed or not runnable. ${INSTALL_HINT}`, { probe }, true);
      const outcome = await prAction(progressTo(pi, ctx, signal), {
        ...args,
        confidence: confidenceOf(args),
      });
      ctx.ui.setStatus("ocr", undefined);
      return result(outcome.text, outcome.details, outcome.isError);
    },
  });

  /* ------------------------------ commands ------------------------------ */

  const usage: Record<string, string> = {
    review:
      "/ocr-review [--from ref] [--to ref] [-c sha] [-b context] [--effort low|medium|high] [--confidence high|all] [--preview] [--interactive]",
    delegate: "/ocr-review-delegate [--from ref] [--to ref] [-c sha] [--confidence high|all]",
    scan: "/ocr-scan [--path a,b] [--repo dir] [--confidence high|all] [--preview] [--interactive]",
    fix: "/ocr-fix [scope flags] [--path a,b] [--scan] [--include-low-confidence] [--dry-run] [--interactive]",
    loop: "/ocr-loop [scope flags] [--max-rounds 1..5] [--no-stop-on-clean] [--interactive]",
    config: "/ocr-config [show|set|unset|test] [key] [value] [--reveal]",
    rules: "/ocr-rules [check <paths…>|scaffold] [--scope project|global] [--overwrite]",
    viewer: "/ocr-viewer [--addr host:port] [--open auto|always|never]",
    pr: "/ocr-pr <number|url> [--post] [--confidence high|all] [--effort low|medium|high]",
  };

  function withHelp(table: FlagTable): FlagTable {
    return { ...table, "--help": { key: "help", type: "boolean" }, "-h": { key: "help", type: "boolean" } };
  }

  async function dispatchCommand(
    name: string,
    table: FlagTable,
    parsed: ParsedFlags,
    ctx: ExtensionCommandContext,
  ): Promise<void> {
    if (boolFlag(parsed.flags, "help")) {
      emit(pi, `\`\`\`\n${usage[name] ?? ""}\n\`\`\``);
      return;
    }
    if (parsed.errors.length > 0) {
      emit(pi, [`**Invalid arguments:**`, ...parsed.errors.map((e) => `- ${e}`), "", "```", usage[name] ?? "", "```"].join("\n"));
      return;
    }
    const needsGit = name !== "config" && name !== "rules" && name !== "viewer";
    const blocked = await ensureToolchain(pi, ctx, needsGit);
    if (blocked !== undefined) {
      ctx.ui.notify("Open Code Review is not ready.", "error");
      emit(pi, blocked);
      return;
    }
    const mctx = await commandContext(pi, ctx);
    const flags = parsed.flags;
    const interactive = boolFlag(flags, "interactive") && !boolFlag(flags, "noInteractive");
    const confidence: ConfidenceFilter = boolFlag(flags, "confidenceAll")
      ? "all"
      : (stringFlag(flags, "confidence") as ConfidenceFilter | undefined) ?? "high";
    const backgroundFromPositionals = parsed.positionals.join(" ").trim();

    let outcome;
    switch (name) {
      case "review": {
        outcome = await reviewAction(mctx, {
          ...reviewParamsFrom(flags),
          ...(backgroundFromPositionals.length > 0 && stringFlag(flags, "background") === undefined
            ? { background: backgroundFromPositionals }
            : {}),
          confidence,
          interactive,
        });
        break;
      }
      case "delegate": {
        outcome = await delegateAction(mctx, {
          ...delegateParamsFrom(flags),
          ...(backgroundFromPositionals.length > 0 ? { background: backgroundFromPositionals } : {}),
          confidence,
        });
        break;
      }
      case "scan": {
        const scoped = scanParamsFrom(flags);
        outcome = await scanAction(mctx, {
          ...scoped,
          ...(scoped.path === undefined && looksLikePath(backgroundFromPositionals)
            ? { path: backgroundFromPositionals }
            : {}),
          confidence,
          interactive,
        });
        break;
      }
      case "fix": {
        outcome = await fixAction(mctx, {
          ...reviewParamsFrom(flags),
          ...(stringFlag(flags, "path") !== undefined ? { path: stringFlag(flags, "path") } : {}),
          ...(boolFlag(flags, "scan") ? { scan: true } : {}),
          ...(boolFlag(flags, "dryRun") ? { dryRun: true } : {}),
          ...(boolFlag(flags, "confidenceAll") ? { includeLowConfidence: true } : {}),
          confidence,
          interactive,
        });
        break;
      }
      case "loop": {
        const mode = stringFlag(flags, "mode");
        outcome = await loopAction(mctx, {
          ...reviewParamsFrom(flags),
          ...(stringFlag(flags, "path") !== undefined ? { path: stringFlag(flags, "path") } : {}),
          ...(mode === "scan" || mode === "review" ? { mode } : {}),
          ...(numberFlag(flags, "maxRounds") !== undefined ? { maxRounds: numberFlag(flags, "maxRounds") } : {}),
          stopOnClean: !boolFlag(flags, "stopOnClean"),
          ...(boolFlag(flags, "confidenceAll") ? { includeLowConfidence: true } : {}),
          confidence,
          interactive,
        });
        break;
      }
      case "config": {
        const positional = parsed.positionals;
        const action = (stringFlag(flags, "action") ?? positional[0]) as
          | "show"
          | "set"
          | "unset"
          | "test"
          | undefined;
        const key = stringFlag(flags, "key") ?? positional[1];
        const value = stringFlag(flags, "value") ?? positional.slice(2).join(" ");
        outcome = await configAction(mctx, {
          ...(action !== undefined ? { action } : {}),
          ...(key !== undefined ? { key } : {}),
          ...(value !== undefined && value.length > 0 ? { value } : {}),
          reveal: boolFlag(flags, "reveal"),
        });
        break;
      }
      case "rules": {
        const positional = parsed.positionals;
        const action = (stringFlag(flags, "action") ?? positional[0]) as "check" | "scaffold" | undefined;
        const pathFlag = stringFlag(flags, "path");
        const paths = pathFlag !== undefined
          ? pathFlag.split(",").map((p) => p.trim()).filter(Boolean)
          : positional.slice(action === "check" ? 1 : 0).flatMap((p) => p.split(",")).map((p) => p.trim()).filter(Boolean);
        for (const path of paths) assertSafePath("path", path);
        const scope = stringFlag(flags, "scope");
        outcome = await rulesAction(mctx, {
          ...(action !== undefined ? { action } : {}),
          ...(paths.length > 0 ? { paths } : {}),
          ...(stringFlag(flags, "repo") !== undefined ? { repo: stringFlag(flags, "repo") } : {}),
          ...(stringFlag(flags, "rule") !== undefined ? { rule: stringFlag(flags, "rule") } : {}),
          ...(scope === "project" || scope === "global" ? { scope } : {}),
          overwrite: boolFlag(flags, "overwrite"),
        });
        break;
      }
      case "viewer": {
        const open = stringFlag(flags, "open");
        outcome = await viewerAction(mctx, {
          ...(stringFlag(flags, "addr") !== undefined ? { addr: stringFlag(flags, "addr") } : {}),
          ...(open === "auto" || open === "always" || open === "never" ? { open } : {}),
        });
        break;
      }
      case "pr": {
        const ref = parsed.positionals[0];
        if (ref === undefined) {
          outcome = { text: `Usage: \`${usage.pr ?? ""}\``, details: {}, isError: true };
          break;
        }
        assertSafePath("PR/MR", ref);
        outcome = await prAction(mctx, {
          ref,
          post: boolFlag(flags, "post"),
          confidence,
          ...(backgroundFromPositionals.length > 1 ? { background: parsed.positionals.slice(1).join(" ") } : {}),
          ...(stringFlag(flags, "repo") !== undefined ? { repo: stringFlag(flags, "repo") } : {}),
          interactive,
        });
        break;
      }
      default:
        outcome = { text: `Unknown command ${name}.`, details: {}, isError: true };
    }
    ctx.ui.setStatus("ocr", undefined);
    if (outcome.isError) ctx.ui.notify("Open Code Review reported an error.", "error");
    emit(pi, outcome.text, outcome.details);
  }

  function runCommand(name: string, table: FlagTable) {
    return async (args: string, ctx: ExtensionCommandContext): Promise<void> => {
      const parsed = parseFlags(tokenize(args), withHelp(table));
      await dispatchCommand(name, table, parsed, ctx);
    };
  }

  pi.registerCommand("ocr", {
    description: "Open Code Review router: review, scan, fix, loop, config, rules, viewer, pr",
    handler: async (args, ctx) => {
      const tokens = tokenize(args);
      if (tokens.length === 0) {
        emit(
          pi,
          [
            "## Open Code Review",
            "",
            "```",
            usage.review,
            usage.scan,
            usage.fix,
            usage.loop,
            usage.config,
            usage.rules,
            usage.viewer,
            usage.pr,
            "```",
            "",
            "Natural language works too: `/ocr review src/auth focusing on auth bypass and race conditions`.",
          ].join("\n"),
        );
        return;
      }
      const known = ["review", "scan", "fix", "loop", "config", "rules", "viewer", "pr", "delegate"];
      const first = tokens[0] ?? "";
      const sub = known.includes(first) ? first : inferSubcommand(args);
      const restTokens = known.includes(first) ? tokens.slice(1) : tokens;
      const table =
        sub === "scan"
          ? SCAN_FLAGS
          : sub === "fix"
            ? FIX_FLAGS
            : sub === "loop"
              ? LOOP_FLAGS
              : sub === "config"
                ? CONFIG_FLAGS
                : sub === "rules"
                  ? RULES_FLAGS
                  : sub === "viewer"
                    ? VIEWER_FLAGS
                    : sub === "pr"
                      ? PR_FLAGS
                      : sub === "delegate"
                        ? DELEGATE_FLAGS
                        : REVIEW_FLAGS;
      const parsed = parseFlags(restTokens, withHelp(table));
      await dispatchCommand(sub, table, parsed, ctx);
    },
  });

  pi.registerCommand("ocr-review", {
    description: "Review workspace changes, a branch range or a commit with Open Code Review",
    handler: runCommand("review", REVIEW_FLAGS),
  });
  pi.registerCommand("ocr-review-delegate", {
    description: "Delegation review: ocr discovers files/rules, this session's model reviews",
    handler: runCommand("delegate", DELEGATE_FLAGS),
  });
  pi.registerCommand("ocr-scan", {
    description: "Full-file scan with Open Code Review",
    handler: runCommand("scan", SCAN_FLAGS),
  });
  pi.registerCommand("ocr-fix", {
    description: "Apply high-confidence Open Code Review fixes in the workspace",
    handler: runCommand("fix", FIX_FLAGS),
  });
  pi.registerCommand("ocr-loop", {
    description: "Fix-and-re-review loop until clean (max 5 rounds)",
    handler: runCommand("loop", LOOP_FLAGS),
  });
  pi.registerCommand("ocr-config", {
    description: "Inspect or change ocr configuration and test the LLM connection",
    handler: runCommand("config", CONFIG_FLAGS),
  });
  pi.registerCommand("ocr-rules", {
    description: "Show effective review rules or scaffold .opencodereview/rule.json",
    handler: runCommand("rules", RULES_FLAGS),
  });
  pi.registerCommand("ocr-viewer", {
    description: "Start the ocr session WebUI viewer and return its URL",
    handler: runCommand("viewer", VIEWER_FLAGS),
  });
  pi.registerCommand("ocr-pr", {
    description: "Review a GitHub PR / GitLab MR and optionally post line-level comments",
    handler: runCommand("pr", PR_FLAGS),
  });
}

/* -------------------------------------------------------------------------- */
/* Flag → parameter conversion                                               */
/* -------------------------------------------------------------------------- */

function looksLikePath(value: string): boolean {
  return value.length > 0 && !/\s/.test(value) && /[/.]/.test(value);
}

function reviewParamsFrom(flags: ParsedFlags["flags"]): ReviewParams {
  const from = stringFlag(flags, "from");
  const to = stringFlag(flags, "to");
  const commit = stringFlag(flags, "commit");
  const background = stringFlag(flags, "background");
  const repo = stringFlag(flags, "repo");
  const exclude = stringFlag(flags, "exclude");
  const rule = stringFlag(flags, "rule");
  const output = stringFlag(flags, "output");
  const resume = stringFlag(flags, "resume");
  const model = stringFlag(flags, "model");
  const provider = stringFlag(flags, "provider");
  const effort = stringFlag(flags, "effort");
  const backgroundFile = stringFlag(flags, "backgroundFile");
  const concurrency = numberFlag(flags, "concurrency");
  const timeout = numberFlag(flags, "timeout");
  return {
    ...(from !== undefined ? { from } : {}),
    ...(to !== undefined ? { to } : {}),
    ...(commit !== undefined ? { commit } : {}),
    ...(background !== undefined ? { background } : {}),
    ...(backgroundFile !== undefined ? { backgroundFile } : {}),
    ...(repo !== undefined ? { repo } : {}),
    ...(exclude !== undefined ? { exclude } : {}),
    ...(rule !== undefined ? { rule } : {}),
    ...(output !== undefined ? { output } : {}),
    ...(resume !== undefined ? { resume } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(provider !== undefined ? { provider } : {}),
    ...(effort === "low" || effort === "medium" || effort === "high" ? { effort } : {}),
    ...(concurrency !== undefined ? { concurrency } : {}),
    ...(timeout !== undefined ? { timeout } : {}),
    ...(boolFlag(flags, "analysis") ? { analysis: true } : {}),
    ...(boolFlag(flags, "preview") ? { preview: true } : {}),
  };
}

function delegateParamsFrom(flags: ParsedFlags["flags"]): DelegateParams {
  const from = stringFlag(flags, "from");
  const to = stringFlag(flags, "to");
  const commit = stringFlag(flags, "commit");
  const background = stringFlag(flags, "background");
  const repo = stringFlag(flags, "repo");
  const exclude = stringFlag(flags, "exclude");
  const rule = stringFlag(flags, "rule");
  const maxGitProcs = numberFlag(flags, "maxGitProcs");
  return {
    ...(from !== undefined ? { from } : {}),
    ...(to !== undefined ? { to } : {}),
    ...(commit !== undefined ? { commit } : {}),
    ...(background !== undefined ? { background } : {}),
    ...(repo !== undefined ? { repo } : {}),
    ...(exclude !== undefined ? { exclude } : {}),
    ...(rule !== undefined ? { rule } : {}),
    ...(maxGitProcs !== undefined ? { maxGitProcs } : {}),
  };
}

function scanParamsFrom(flags: ParsedFlags["flags"]): ScanParams {
  const path = stringFlag(flags, "path");
  const repo = stringFlag(flags, "repo");
  const background = stringFlag(flags, "background");
  const exclude = stringFlag(flags, "exclude");
  const rule = stringFlag(flags, "rule");
  const output = stringFlag(flags, "output");
  const resume = stringFlag(flags, "resume");
  const model = stringFlag(flags, "model");
  const provider = stringFlag(flags, "provider");
  const concurrency = numberFlag(flags, "concurrency");
  const timeout = numberFlag(flags, "timeout");
  return {
    ...(path !== undefined ? { path } : {}),
    ...(repo !== undefined ? { repo } : {}),
    ...(background !== undefined ? { background } : {}),
    ...(exclude !== undefined ? { exclude } : {}),
    ...(rule !== undefined ? { rule } : {}),
    ...(output !== undefined ? { output } : {}),
    ...(resume !== undefined ? { resume } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(provider !== undefined ? { provider } : {}),
    ...(concurrency !== undefined ? { concurrency } : {}),
    ...(timeout !== undefined ? { timeout } : {}),
    ...(boolFlag(flags, "preview") ? { preview: true } : {}),
    ...(boolFlag(flags, "noPlan") ? { noPlan: true } : {}),
  };
}
