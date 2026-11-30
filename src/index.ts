/**
 * pi extension entry point: registers tools, commands and the `/ocr` router.
 *
 * Load with `pi -e ./src/index.ts`, or install the package (see README).
 */

import type {
  AgentToolUpdateCallback,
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
  detailFlag,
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
  authAction,
  configAction,
  delegateAction,
  doctorAction,
  fixAction,
  loopAction,
  prAction,
  reviewAction,
  rulesAction,
  scanAction,
  sessionsAction,
  viewerAction,
  type ActionContext,
  type ActionResult,
  type AuthAction,
  type PrActionParams,
} from "./actions.ts";
import type { ConfidenceFilter, ExecHost } from "./types.ts";
import { DEFAULT_VIEWER_ADDR, stopViewer } from "./modes.ts";
import { spawnCollect } from "./spawn.ts";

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

/** `pi.exec` buffers output; add the streaming variant so long runs report progress. */
function streamHost(pi: ExtensionAPI): ExecHost {
  return {
    exec: (command, args, options) => pi.exec(command, args, options),
    stream: spawnCollect,
  };
}

function actionContext(
  pi: ExtensionAPI,
  ctx: { cwd: string; ui: ActionContext["ui"] },
  signal?: AbortSignal,
  onUpdate?: AgentToolUpdateCallback,
): ActionContext {
  return {
    host: streamHost(pi),
    cwd: ctx.cwd,
    ui: ctx.ui,
    ...(signal !== undefined ? { signal } : {}),
    onProgress: (message: string) => {
      ctx.ui?.setStatus("ocr", message);
      // The model sees the same status text the user does, while the call runs.
      onUpdate?.({ content: [{ type: "text", text: message }], details: {} });
    },
  };
}

const progressTo = (
  pi: ExtensionAPI,
  ctx: ExtensionToolContext,
  signal: AbortSignal | undefined,
  onUpdate?: AgentToolUpdateCallback,
): ActionContext => actionContext(pi, ctx, signal, onUpdate);

const commandContext = (pi: ExtensionAPI, ctx: ExtensionCommandContext): ActionContext =>
  actionContext(pi, ctx);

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
    if (!ocr.available)
      return `Install finished but \`ocr\` still cannot run: ${ocr.message ?? "unknown error"}. ${INSTALL_HINT}`;
  }
  // An installed version outside the supported range needs an upgrade, not an install.
  if (ocr.supported === false) return ocrVersionBlocker(ocr.message);

  if (needGit) {
    const git = await probeGit(pi, ctx.cwd);
    if (!git.available) return `git is required for this workflow. ${git.message ?? ""}`;
    if (git.supported !== true) return `git >= 2.41 is required. ${git.message ?? ""}`;
  }
  return undefined;
}

const GIT_REQUIREMENT = ">= 2.41";

function ocrVersionBlocker(message: string | undefined): string {
  return `${message ?? "The installed ocr version is not supported."} Upgrade ocr to >=1.14 <2, then retry.`;
}

/**
 * Side-effect-free precheck for tools: no install prompt, no UI. Returns the
 * readable error when a prerequisite is missing, or `undefined` when ready.
 */
export async function toolPrecheck(
  pi: ExtensionAPI,
  cwd: string,
  needGit: boolean,
): Promise<ToolReturn | undefined> {
  const probe = await probeOcr(pi, cwd);
  if (!probe.available)
    return result(`ocr is not installed or not runnable. ${INSTALL_HINT}`, { probe }, true);
  if (probe.supported === false) return result(ocrVersionBlocker(probe.message), { probe }, true);

  if (needGit) {
    const git = await probeGit(pi, cwd);
    if (!git.available)
      return result(
        `git ${GIT_REQUIREMENT} is required for this tool but git could not be run: ${git.message ?? "unknown error"}. Install git ${GIT_REQUIREMENT} or upgrade it, then retry.`,
        { probe, git },
        true,
      );
    if (git.supported !== true)
      return result(
        `${git.message ?? "git is older than required."} This tool needs git ${GIT_REQUIREMENT}; upgrade git and retry.`,
        { probe, git },
        true,
      );
  }
  return undefined;
}

/** Time an action call so tool details carry a uniform `elapsedMs`. */
async function timedAction(
  run: () => Promise<ActionResult>,
): Promise<{ outcome: ActionResult; elapsedMs: number }> {
  const started = performance.now();
  const outcome = await run();
  return { outcome, elapsedMs: Math.round(performance.now() - started) };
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
  to: Type.Optional(
    Type.String({ description: "Head ref; defaults to the working tree, or HEAD with from." }),
  ),
  commit: Type.Optional(
    Type.String({ description: "Review one commit against its parent, e.g. HEAD~1 or a SHA." }),
  ),
  background: Type.Optional(
    Type.String({ description: "Business/requirement context for the review." }),
  ),
  backgroundFile: Type.Optional(
    Type.String({ description: "File containing business context (-b equivalent)." }),
  ),
  repo: Type.Optional(Type.String({ description: "Repository root (defaults to cwd)." })),
  concurrency: Type.Optional(
    Type.Number({ description: "Max concurrent review subtasks (1-64)." }),
  ),
  timeout: Type.Optional(Type.Number({ description: "Per-run ocr timeout in minutes (1-1440)." })),
  effort: Effort,
  model: Type.Optional(Type.String({ description: "Override the ocr model for this run." })),
  provider: Type.Optional(Type.String({ description: "Override the ocr provider for this run." })),
  exclude: Type.Optional(Type.String({ description: "Comma-separated gitignore-style excludes." })),
  resume: Type.Optional(Type.String({ description: "Resume a previous ocr session id." })),
  rule: Type.Optional(
    Type.String({ description: "Path to a rule JSON file (highest precedence)." }),
  ),
  analysis: Type.Optional(
    Type.Boolean({ description: "Add behaviour/impact/maintainer-decision analysis." }),
  ),
  preview: Type.Optional(Type.Boolean({ description: "List reviewable files only; no LLM call." })),
  confidence: Confidence,
  output: Type.Optional(Type.String({ description: "Keep the full JSON result at this path." })),
  sarif: Type.Optional(Type.String({ description: "Write findings as SARIF 2.1.0 at this path." })),
  saveMd: Type.Optional(Type.String({ description: "Write the Markdown report at this path." })),
  interactive: Type.Optional(
    Type.Boolean({ description: "Open the findings navigator after the review." }),
  ),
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
  path: Type.Optional(
    Type.String({ description: "Comma-separated repo-relative files/directories to scan." }),
  ),
  repo: Type.Optional(Type.String({ description: "Repository root." })),
  background: Type.Optional(Type.String({ description: "Requirement/business context." })),
  concurrency: Type.Optional(Type.Number({ description: "Max concurrent scan subtasks (1-64)." })),
  timeout: Type.Optional(Type.Number({ description: "Per-run timeout in minutes." })),
  model: Type.Optional(Type.String({ description: "Override model for this run." })),
  provider: Type.Optional(Type.String({ description: "Override provider for this run." })),
  exclude: Type.Optional(Type.String({ description: "Comma-separated excludes." })),
  resume: Type.Optional(Type.String({ description: "Resume a previous scan session id." })),
  rule: Type.Optional(Type.String({ description: "Rule file path." })),
  preview: Type.Optional(
    Type.Boolean({ description: "List files that would be scanned; no LLM call." }),
  ),
  noPlan: Type.Optional(Type.Boolean({ description: "Skip the per-file PLAN_TASK pre-pass." })),
  confidence: Confidence,
  output: Type.Optional(Type.String({ description: "Keep the full JSON result at this path." })),
  sarif: Type.Optional(Type.String({ description: "Write findings as SARIF 2.1.0 at this path." })),
  saveMd: Type.Optional(Type.String({ description: "Write the Markdown report at this path." })),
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
  path: Type.Optional(
    Type.String({ description: "Scan these files instead of reviewing a diff." }),
  ),
  scan: Type.Optional(Type.Boolean({ description: "Use a full-file scan as the finding source." })),
  confidence: Confidence,
  includeLowConfidence: Type.Optional(
    Type.Boolean({ description: "Also apply medium/low findings (default false)." }),
  ),
  dryRun: Type.Optional(Type.Boolean({ description: "Report edits without writing files." })),
  apply: Type.Optional(
    Type.Boolean({
      description:
        "Write the fixes. Omitted/false returns a plan only; set true after the user agrees.",
    }),
  ),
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
  stopOnClean: Type.Optional(
    Type.Boolean({ description: "Stop as soon as a round is clean (default true)." }),
  ),
  includeLowConfidence: Type.Optional(
    Type.Boolean({ description: "Also fix medium/low findings." }),
  ),
  apply: Type.Optional(
    Type.Boolean({
      description: "Required to run: the loop writes fixes. Set true only after the user agrees.",
    }),
  ),
  confidence: Confidence,
  output: Type.Optional(Type.String({ description: "Keep the final JSON result at this path." })),
  interactive: Type.Optional(
    Type.Boolean({ description: "Open the findings navigator at the end." }),
  ),
});

const ViewerSchema = Type.Object({
  action: Type.Optional(
    Type.Union([Type.Literal("start"), Type.Literal("stop")], {
      description:
        "start (default) launches the viewer, or reuses the one already bound to `addr`; stop terminates the viewer this tool started.",
    }),
  ),
  addr: Type.Optional(Type.String({ description: "Listen address, e.g. localhost:5483." })),
  open: Type.Optional(
    Type.Union([Type.Literal("auto"), Type.Literal("always"), Type.Literal("never")], {
      description: "Open the browser: auto/always/never (default never, we return the URL).",
    }),
  ),
});

const ConfigSchema = Type.Object({
  action: Type.Optional(
    Type.Union(
      [Type.Literal("show"), Type.Literal("set"), Type.Literal("unset"), Type.Literal("test")],
      {
        description: "show config (redacted), set a key, unset a key, or run `ocr llm test`.",
      },
    ),
  ),
  key: Type.Optional(
    Type.String({ description: "Config key, e.g. provider, model, providers.openai.url." }),
  ),
  value: Type.Optional(Type.String({ description: "Value for the key." })),
});

const RulesSchema = Type.Object({
  action: Type.Optional(
    Type.Union([Type.Literal("check"), Type.Literal("scaffold")], {
      description:
        "check = show effective rules; scaffold = create/update .opencodereview/rule.json.",
    }),
  ),
  paths: Type.Optional(
    Type.Array(Type.String(), { description: "Files to resolve rules for (check)." }),
  ),
  repo: Type.Optional(Type.String({ description: "Repository root." })),
  rule: Type.Optional(Type.String({ description: "Explicit rule file (highest precedence)." })),
  scope: Type.Optional(
    Type.Union([Type.Literal("project"), Type.Literal("global")], {
      description: "Where scaffold writes the rule file.",
    }),
  ),
  overwrite: Type.Optional(
    Type.Boolean({ description: "Replace an existing rule file when scaffolding." }),
  ),
});

const PrSchema = Type.Object({
  ref: Type.String({ description: "PR/MR number or URL." }),
  post: Type.Optional(
    Type.Boolean({ description: "Post the review after an explicit confirmation dialog." }),
  ),
  confidence: Confidence,
  effort: Effort,
  background: Type.Optional(
    Type.String({ description: "Extra context added to the PR title/body." }),
  ),
  repo: Type.Optional(Type.String({ description: "Repository root." })),
  interactive: Type.Optional(Type.Boolean({ description: "Open the findings navigator." })),
});

const AUTH_ACTIONS: readonly AuthAction[] = ["status", "login", "providers", "models"];

/** `/ocr-auth` takes one read-only action; login is printed, never executed. */
export const AUTH_FLAGS: FlagTable = {
  "--action": { key: "action", type: "string", values: [...AUTH_ACTIONS] },
};

/** `/ocr-setup` is a doctor: no flags, no writes, no installs. */
export const SETUP_FLAGS: FlagTable = {};

/** `/ocr-sessions` selects from saved sessions; the review path resumes it. */
export const SESSIONS_FLAGS: FlagTable = {};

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
  /**
   * Viewers this session started or adopted. `ocr viewer` is spawned detached
   * and has no idle timeout, so quitting pi is the only chance to end it.
   */
  const trackedViewers = new Set<string>();

  pi.on("session_shutdown", async (event) => {
    // Replacement flows (reload/new/resume/fork) leave the viewer for the next
    // instance to reuse; only a real exit would orphan it.
    if (event.reason !== "quit") return;
    await Promise.all([...trackedViewers].map((addr) => stopViewer({ addr })));
    trackedViewers.clear();
  });

  /* ------------------------------- tools -------------------------------- */

  pi.registerTool({
    name: "ocr_review",
    label: "Open Code Review",
    description:
      "Run Open Code Review (ocr) on workspace changes, a ref range or a single commit. Returns a concise severity-ranked summary plus structured findings. Use preview:true for a no-LLM file list.",
    parameters: ReviewSchema,
    async execute(_toolCallId, params, signal, onUpdate, ctx) {
      const args = params as ReviewArgs;
      const blocked = await toolPrecheck(pi, ctx.cwd, true);
      if (blocked !== undefined) return blocked;
      const { outcome, elapsedMs } = await timedAction(() =>
        reviewAction(progressTo(pi, ctx, signal, onUpdate), {
          ...args,
          confidence: confidenceOf(args),
        }),
      );
      ctx.ui.setStatus("ocr", undefined);
      return result(outcome.text, { ...outcome.details, elapsedMs }, outcome.isError);
    },
  });

  pi.registerTool({
    name: "ocr_delegate",
    label: "Open Code Review (delegate)",
    description:
      "Delegation mode: use ocr's deterministic file discovery, diff/range resolution and rule resolution, then review with THIS session's model. No separate ocr model or API key is needed. Returns a review packet to analyse.",
    parameters: DelegateSchema,
    async execute(_toolCallId, params, signal, onUpdate, ctx) {
      const args = params as DelegateArgs;
      const blocked = await toolPrecheck(pi, ctx.cwd, true);
      if (blocked !== undefined) return blocked;
      const { outcome, elapsedMs } = await timedAction(() =>
        delegateAction(progressTo(pi, ctx, signal, onUpdate), {
          ...args,
          confidence: confidenceOf(args),
        }),
      );
      ctx.ui.setStatus("ocr", undefined);
      return result(outcome.text, { ...outcome.details, elapsedMs }, outcome.isError);
    },
  });

  pi.registerTool({
    name: "ocr_scan",
    label: "Open Code Review (scan)",
    description:
      "Scan whole files (no diff required) with Open Code Review. Supports path scoping, effort-free full-repo scans, excludes and JSON output.",
    parameters: ScanSchema,
    async execute(_toolCallId, params, signal, onUpdate, ctx) {
      const args = params as ScanArgs;
      const blocked = await toolPrecheck(pi, ctx.cwd, true);
      if (blocked !== undefined) return blocked;
      const { outcome, elapsedMs } = await timedAction(() =>
        scanAction(progressTo(pi, ctx, signal, onUpdate), {
          ...args,
          confidence: confidenceOf(args),
        }),
      );
      ctx.ui.setStatus("ocr", undefined);
      return result(outcome.text, { ...outcome.details, elapsedMs }, outcome.isError);
    },
  });

  pi.registerTool({
    name: "ocr_fix",
    label: "Open Code Review (fix)",
    description:
      "Review or scan, then apply ocr's proposed replacements in the workspace. High/critical findings only by default; ambiguous or missing `existing_code` matches are skipped and reported.",
    parameters: FixSchema,
    async execute(_toolCallId, params, signal, onUpdate, ctx) {
      const args = params as FixArgs;
      const blocked = await toolPrecheck(pi, ctx.cwd, true);
      if (blocked !== undefined) return blocked;
      // A tool call is model-initiated: never write on the model's say-so alone.
      // A plan is the default; `apply: true` is the explicit opt-in.
      const apply = args.apply === true;
      if (apply && ctx.ui !== undefined) {
        const approved = await ctx.ui.confirm(
          "Apply OCR fixes?",
          "Write ocr's proposed replacements to the workspace?",
        );
        if (!approved) {
          return result(
            "Fix cancelled: no files were written.",
            { dryRun: true, applied: 0 },
            false,
          );
        }
      }
      const { outcome, elapsedMs } = await timedAction(() =>
        fixAction(progressTo(pi, ctx, signal, onUpdate), {
          ...args,
          confidence: confidenceOf(args),
          dryRun: !apply || args.dryRun === true,
        }),
      );
      ctx.ui.setStatus("ocr", undefined);
      return result(outcome.text, { ...outcome.details, elapsedMs }, outcome.isError);
    },
  });

  pi.registerTool({
    name: "ocr_loop",
    label: "Open Code Review (loop)",
    description:
      "Adversarial fix-and-re-review loop: review/scan, apply high-confidence fixes, re-review, and verify previous findings are resolved with no regressions. Max 5 rounds.",
    parameters: LoopSchema,
    async execute(_toolCallId, params, signal, onUpdate, ctx) {
      const args = params as LoopArgs;
      const blocked = await toolPrecheck(pi, ctx.cwd, true);
      if (blocked !== undefined) return blocked;
      // The loop writes by design, so it needs an explicit opt-in from the caller.
      if (args.apply !== true) {
        return result(
          "ocr_loop writes fixes and needs `apply: true`. Ask the user first, then retry; use ocr_review for a read-only pass.",
          { apply: false },
          true,
        );
      }
      if (ctx.ui !== undefined) {
        const approved = await ctx.ui.confirm(
          "Run the fix loop?",
          "Each round applies high-confidence fixes and re-reviews. Files in the workspace will change.",
        );
        if (!approved) {
          return result(
            "Loop cancelled: no files were written.",
            { dryRun: true, applied: 0 },
            false,
          );
        }
      }
      const { outcome, elapsedMs } = await timedAction(() =>
        loopAction(progressTo(pi, ctx, signal, onUpdate), {
          ...args,
          confidence: confidenceOf(args),
        }),
      );
      ctx.ui.setStatus("ocr", undefined);
      return result(outcome.text, { ...outcome.details, elapsedMs }, outcome.isError);
    },
  });

  pi.registerTool({
    name: "ocr_viewer",
    label: "Open Code Review (viewer)",
    description:
      'Start `ocr viewer` (session-history WebUI) detached and return its local URL, PID and log path. A repeat call reuses the running viewer; action "stop" ends it.',
    parameters: ViewerSchema,
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const args = params as ViewerArgs;
      const blocked = await toolPrecheck(pi, ctx.cwd, false);
      if (blocked !== undefined) return blocked;
      const action = args.action ?? "start";
      const addr = args.addr ?? DEFAULT_VIEWER_ADDR;
      const outcome = await viewerAction({ host: pi, cwd: ctx.cwd, ui: ctx.ui }, args);
      // Track the address only once the viewer really started (or really stopped).
      if (!outcome.isError) {
        if (action === "start") trackedViewers.add(addr);
        else trackedViewers.delete(addr);
      }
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
      const blocked = await toolPrecheck(pi, ctx.cwd, false);
      if (blocked !== undefined) return blocked;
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
    async execute(_toolCallId, params, signal, onUpdate, ctx) {
      const args = params as PrArgs;
      const blocked = await toolPrecheck(pi, ctx.cwd, true);
      if (blocked !== undefined) return blocked;
      const { outcome, elapsedMs } = await timedAction(() =>
        prAction(progressTo(pi, ctx, signal, onUpdate), {
          ...args,
          confidence: confidenceOf(args),
        }),
      );
      ctx.ui.setStatus("ocr", undefined);
      return result(outcome.text, { ...outcome.details, elapsedMs }, outcome.isError);
    },
  });

  /* ------------------------------ commands ------------------------------ */

  const usage: Record<string, string> = {
    review:
      "/ocr-review [--from ref] [--to ref] [-c sha] [-b context] [--effort low|medium|high] [--confidence high|all] [--progress off|phases|detail] [--sarif out.sarif] [--save-md out.md] [--preview] [--interactive]",
    delegate: "/ocr-review-delegate [--from ref] [--to ref] [-c sha] [--confidence high|all]",
    scan: "/ocr-scan [--path a,b] [--repo dir] [--batch none|by-language|by-directory] [--confidence high|all] [--progress off|phases|detail] [--sarif out.sarif] [--save-md out.md] [--preview] [--interactive]",
    fix: "/ocr-fix [scope flags] [--path a,b] [--scan] [--include-low-confidence] [--dry-run] [--progress off|phases|detail] [--interactive]",
    loop: "/ocr-loop [scope flags] [--max-rounds 1..5] [--no-stop-on-clean] [--progress off|phases|detail] [--interactive]",
    config: "/ocr-config [show|set|unset|test] [key] [value] [--reveal]",
    rules: "/ocr-rules [check <paths…>|scaffold] [--scope project|global] [--overwrite]",
    viewer: "/ocr-viewer [--addr host:port] [--open auto|always|never] [--stop]",
    pr: "/ocr-pr <number|url> [--post] [--confidence high|all] [--effort low|medium|high]",
    setup: "/ocr-setup",
    auth: "/ocr-auth [status|login|providers|models]",
    sessions: "/ocr-sessions",
  };

  function withHelp(table: FlagTable): FlagTable {
    return {
      ...table,
      "--help": { key: "help", type: "boolean" },
      "-h": { key: "help", type: "boolean" },
    };
  }

  async function dispatchCommand(
    name: string,
    parsed: ParsedFlags,
    ctx: ExtensionCommandContext,
  ): Promise<void> {
    if (boolFlag(parsed.flags, "help")) {
      emit(pi, `\`\`\`\n${usage[name] ?? ""}\n\`\`\``);
      return;
    }
    const flagErrors = [...parsed.errors, ...unsupportedFlagErrors(name, parsed.flags)];
    if (flagErrors.length > 0) {
      emit(
        pi,
        [
          `**Invalid arguments:**`,
          ...flagErrors.map((e) => `- ${e}`),
          "",
          "```",
          usage[name] ?? "",
          "```",
        ].join("\n"),
      );
      return;
    }
    // A path positional is a routing mistake, not background context. Answer before
    // any toolchain prompt so `/ocr src/auth.ts` never asks to install ocr first.
    const misrouted =
      name === "review" ? misroutedPath(parsed.positionals, parsed.flags) : undefined;
    if (misrouted !== undefined) {
      const command = `/ocr-scan --path ${quoteForCommand(misrouted)}`;
      ctx.ui.notify("Use /ocr-scan for a path.", "info");
      emit(
        pi,
        [
          "That looks like a path. Use `/ocr-scan --path <path>` to review the whole file.",
          "",
          `\`${command}\``,
        ].join("\n"),
        { hint: "path-misroute", path: misrouted, command },
      );
      return;
    }

    // The doctor and the auth helpers report gaps themselves; prompting to install
    // (or blocking on git) would turn a read-only diagnostic into a wizard.
    if (name !== "setup" && name !== "auth") {
      const needsGit =
        name !== "config" && name !== "rules" && name !== "viewer" && name !== "sessions";
      const blocked = await ensureToolchain(pi, ctx, needsGit);
      if (blocked !== undefined) {
        ctx.ui.notify("Open Code Review is not ready.", "error");
        emit(pi, blocked);
        return;
      }
    }
    const mctx = commandContext(pi, ctx);
    const flags = parsed.flags;
    const longRunning =
      (name === "review" ||
        name === "scan" ||
        name === "fix" ||
        name === "loop" ||
        name === "pr") &&
      !boolFlag(flags, "preview");
    if (longRunning) {
      ctx.ui.notify("Open Code Review started; this can take a few minutes.", "info");
    }
    const interactive = boolFlag(flags, "interactive") && !boolFlag(flags, "noInteractive");
    const confidence: ConfidenceFilter = boolFlag(flags, "confidenceAll")
      ? "all"
      : ((stringFlag(flags, "confidence") as ConfidenceFilter | undefined) ?? "high");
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
      case "setup": {
        outcome = await doctorAction(mctx);
        break;
      }
      case "auth": {
        const positional = parsed.positionals[0];
        const action = (stringFlag(flags, "action") ?? positional ?? "status") as
          | AuthAction
          | string;
        if (!AUTH_ACTIONS.includes(action as AuthAction)) {
          outcome = {
            text: `Unknown auth action "${action}".\n\n\`${usage.auth ?? ""}\``,
            details: { action },
            isError: true,
          };
          break;
        }
        outcome = await authAction(mctx, { action: action as AuthAction });
        break;
      }
      case "sessions": {
        outcome = await sessionsAction(mctx);
        break;
      }
      case "delegate": {
        outcome = await delegateAction(mctx, {
          ...delegateParamsFrom(flags),
          ...(backgroundFromPositionals.length > 0 && stringFlag(flags, "background") === undefined
            ? { background: backgroundFromPositionals }
            : {}),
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
        const fix = fixParamsFrom(flags);
        outcome = await fixAction(mctx, {
          ...fix,
          ...(confidence === "all" ? { includeLowConfidence: true } : {}),
          confidence,
          interactive,
        });
        break;
      }
      case "loop": {
        const loop = loopParamsFrom(flags);
        outcome = await loopAction(mctx, {
          ...loop,
          ...(confidence === "all" ? { includeLowConfidence: true } : {}),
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
        // A bare path is a thing to check, not a subcommand: `/ocr-rules src/a.ts` used to
        // read "src/a.ts" as the action and scaffold a rule file instead of checking.
        const first = positional[0];
        const positionalAction = first === "check" || first === "scaffold" ? first : undefined;
        const action = (stringFlag(flags, "action") ?? positionalAction) as
          | "check"
          | "scaffold"
          | undefined;
        const pathFlag = stringFlag(flags, "path");
        const paths =
          pathFlag !== undefined
            ? pathFlag
                .split(",")
                .map((p) => p.trim())
                .filter(Boolean)
            : positional
                .slice(action === "check" ? 1 : 0)
                .flatMap((p) => p.split(","))
                .map((p) => p.trim())
                .filter(Boolean);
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
        const stop = boolFlag(flags, "stop");
        const addr = stringFlag(flags, "addr") ?? DEFAULT_VIEWER_ADDR;
        outcome = await viewerAction(mctx, {
          action: stop ? "stop" : "start",
          ...(stringFlag(flags, "addr") !== undefined ? { addr: stringFlag(flags, "addr") } : {}),
          ...(open === "auto" || open === "always" || open === "never" ? { open } : {}),
        });
        if (!outcome.isError) {
          if (stop) trackedViewers.delete(addr);
          else trackedViewers.add(addr);
        }
        break;
      }
      case "pr": {
        const ref = parsed.positionals[0];
        if (ref === undefined) {
          outcome = { text: `Usage: \`${usage.pr ?? ""}\``, details: {}, isError: true };
          break;
        }
        assertSafePath("PR/MR", ref);
        const extraContext = parsed.positionals.slice(1).join(" ").trim();
        const background = stringFlag(flags, "background") ?? extraContext;
        outcome = await prAction(mctx, {
          ref,
          ...prParamsFrom(flags),
          ...(background.length > 0 ? { background } : {}),
          confidence,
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

  /**
   * Argument validation runs outside the actions' own error handling, so a bad
   * `--path`/`--from` would otherwise reject the command handler with a raw error.
   */
  async function runSafely(ctx: ExtensionCommandContext, run: () => Promise<void>): Promise<void> {
    try {
      await run();
    } catch (error) {
      ctx.ui.notify(`OCR: ${error instanceof Error ? error.message : String(error)}`, "error");
    }
  }

  function runCommand(name: string, table: FlagTable) {
    return async (args: string, ctx: ExtensionCommandContext): Promise<void> => {
      const tokenErrors: string[] = [];
      const parsed = parseFlags(tokenize(args, tokenErrors), withHelp(table));
      parsed.errors.unshift(...tokenErrors);
      await runSafely(ctx, () => dispatchCommand(name, parsed, ctx));
    };
  }

  pi.registerCommand("ocr", {
    description:
      "Open Code Review router: review, scan, fix, loop, config, rules, viewer, pr, setup, auth, sessions",
    handler: async (args, ctx) => {
      const tokenErrors: string[] = [];
      const tokens = tokenize(args, tokenErrors);
      if (tokenErrors.length > 0) {
        emit(
          pi,
          [
            "**Invalid arguments:**",
            ...tokenErrors.map((error) => `- ${error}`),
            "",
            "Check the quoting and try again.",
          ].join("\n"),
        );
        return;
      }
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
            usage.setup,
            usage.auth,
            usage.sessions,
            "```",
            "",
            "Natural language works too: `/ocr review src/auth focusing on auth bypass and race conditions`.",
          ].join("\n"),
        );
        return;
      }
      const TABLES: Record<string, FlagTable> = {
        review: REVIEW_FLAGS,
        scan: SCAN_FLAGS,
        fix: FIX_FLAGS,
        loop: LOOP_FLAGS,
        config: CONFIG_FLAGS,
        rules: RULES_FLAGS,
        viewer: VIEWER_FLAGS,
        pr: PR_FLAGS,
        delegate: DELEGATE_FLAGS,
        setup: SETUP_FLAGS,
        auth: AUTH_FLAGS,
        sessions: SESSIONS_FLAGS,
      };

      const known = [
        "review",
        "scan",
        "fix",
        "loop",
        "config",
        "rules",
        "viewer",
        "pr",
        "delegate",
        "setup",
        "auth",
        "sessions",
      ];
      const first = tokens[0] ?? "";
      const sub = known.includes(first) ? first : inferSubcommand(args);
      const restTokens = known.includes(first) ? tokens.slice(1) : tokens;
      const table = TABLES[sub] ?? REVIEW_FLAGS;
      const parsed = parseFlags(restTokens, withHelp(table));
      await runSafely(ctx, () => dispatchCommand(sub, parsed, ctx));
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
  pi.registerCommand("ocr-setup", {
    description: "Read-only readiness check: ocr, git, auth, config and rule file",
    handler: runCommand("setup", SETUP_FLAGS),
  });
  pi.registerCommand("ocr-auth", {
    description: "Inspect OCR auth state, print the login command, or list providers/models",
    handler: runCommand("auth", AUTH_FLAGS),
  });
  pi.registerCommand("ocr-sessions", {
    description: "Pick a saved review session and resume it through the review path",
    handler: runCommand("sessions", SESSIONS_FLAGS),
  });
}

/* -------------------------------------------------------------------------- */
/* Flag → parameter conversion                                               */
/* -------------------------------------------------------------------------- */

const FILE_EXTENSION_RE =
  /\.(?:[cm]?[jt]sx?|jsonc?|mdx?|py|go|rs|java|kt|kts|rb|php|cs|css|s[ac]ss|html?|ya?ml|toml|sh|bash|zsh|fish|sql|vue|svelte|swift|m|mm|[ch]|cc|cpp|hpp|lua|r|exs?|erl|hrl|dart|scala|clj[sc]?|tf|hcl|proto|graphql|gql|xml|ini|conf|env)$/iu;

/**
 * A value the user most likely meant as a file path. Separators win even when
 * the path contains spaces; a trailing source extension or `file:line` counts too.
 */
export function looksLikePath(value: string): boolean {
  const trimmed = value.trim();
  if (trimmed.length === 0) return false;
  if (/[/\\]/u.test(trimmed)) return true;
  if (/^\.{1,2}$/u.test(trimmed)) return true;
  if (/^[A-Za-z]:[\\/]/u.test(trimmed)) return true;
  if (FILE_EXTENSION_RE.test(trimmed)) return true;
  if (/^[^\s:]+:\d+(?::\d+)?$/u.test(trimmed)) return true;
  return false;
}

/**
 * A review positional that is really a path. Explicit `--from`/`--to`/`--commit`
 * scope wins, because `/ocr review --from main src/auth.ts` is a legitimate ref
 * range whose paths are just context.
 */
function misroutedPath(
  positionals: readonly string[],
  flags: ParsedFlags["flags"],
): string | undefined {
  if (
    stringFlag(flags, "from") !== undefined ||
    stringFlag(flags, "to") !== undefined ||
    stringFlag(flags, "commit") !== undefined
  ) {
    return undefined;
  }
  const first = positionals[0];
  if (first === undefined || !looksLikePath(first)) return undefined;
  if (positionals.length === 1) return first;
  // `src/my file.ts` arrives as two positionals; rejoin only when every part is path-like.
  return positionals.every((part) => looksLikePath(part)) ? positionals.join(" ") : first;
}

/** Display-only quoting for the corrected command; nothing here is executed. */
function quoteForCommand(value: string): string {
  // oxlint-disable-next-line no-control-regex
  const clean = value.replace(/[\r\n\u0000-\u001f]/gu, " ").trim();
  return /\s/u.test(clean) ? `"${clean.replaceAll('"', "'")}"` : clean;
}

export function reviewParamsFrom(flags: ParsedFlags["flags"]): ReviewParams {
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
  const maxTokens = numberFlag(flags, "maxTokens");
  const maxTokensBudget = numberFlag(flags, "maxTokensBudget");
  const sarif = stringFlag(flags, "sarif");
  const saveMd = stringFlag(flags, "saveMd");
  const maxTools = numberFlag(flags, "maxTools");
  const maxGitProcs = numberFlag(flags, "maxGitProcs");
  return {
    progress: detailFlag(flags) ?? "phases",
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
    ...(maxTokens !== undefined ? { maxTokens } : {}),
    ...(maxTokensBudget !== undefined ? { maxTokensBudget } : {}),
    ...(sarif !== undefined ? { sarif } : {}),
    ...(saveMd !== undefined ? { saveMd } : {}),
    ...(maxTools !== undefined ? { maxTools } : {}),
    ...(maxGitProcs !== undefined ? { maxGitProcs } : {}),
    ...(boolFlag(flags, "analysis") ? { analysis: true } : {}),
    ...(boolFlag(flags, "noFilter") ? { noFilter: true } : {}),
    ...(boolFlag(flags, "preview") ? { preview: true } : {}),
  };
}

export function delegateParamsFrom(flags: ParsedFlags["flags"]): DelegateParams {
  const from = stringFlag(flags, "from");
  const to = stringFlag(flags, "to");
  const commit = stringFlag(flags, "commit");
  const background = stringFlag(flags, "background");
  const backgroundFile = stringFlag(flags, "backgroundFile");
  const repo = stringFlag(flags, "repo");
  const exclude = stringFlag(flags, "exclude");
  const rule = stringFlag(flags, "rule");
  const maxGitProcs = numberFlag(flags, "maxGitProcs");
  return {
    ...(from !== undefined ? { from } : {}),
    ...(to !== undefined ? { to } : {}),
    ...(commit !== undefined ? { commit } : {}),
    ...(background !== undefined ? { background } : {}),
    ...(backgroundFile !== undefined ? { backgroundFile } : {}),
    ...(repo !== undefined ? { repo } : {}),
    ...(exclude !== undefined ? { exclude } : {}),
    ...(rule !== undefined ? { rule } : {}),
    ...(maxGitProcs !== undefined ? { maxGitProcs } : {}),
  };
}

export function scanParamsFrom(flags: ParsedFlags["flags"]): ScanParams {
  const path = stringFlag(flags, "path");
  const repo = stringFlag(flags, "repo");
  const background = stringFlag(flags, "background");
  const backgroundFile = stringFlag(flags, "backgroundFile");
  const exclude = stringFlag(flags, "exclude");
  const rule = stringFlag(flags, "rule");
  const output = stringFlag(flags, "output");
  const resume = stringFlag(flags, "resume");
  const model = stringFlag(flags, "model");
  const provider = stringFlag(flags, "provider");
  const concurrency = numberFlag(flags, "concurrency");
  const timeout = numberFlag(flags, "timeout");
  const maxTokens = numberFlag(flags, "maxTokens");
  const maxTokensBudget = numberFlag(flags, "maxTokensBudget");
  const sarif = stringFlag(flags, "sarif");
  const saveMd = stringFlag(flags, "saveMd");
  const maxTools = numberFlag(flags, "maxTools");
  const maxGitProcs = numberFlag(flags, "maxGitProcs");
  const batch = stringFlag(flags, "batch");
  return {
    progress: detailFlag(flags) ?? "phases",
    ...(path !== undefined ? { path } : {}),
    ...(repo !== undefined ? { repo } : {}),
    ...(background !== undefined ? { background } : {}),
    ...(backgroundFile !== undefined ? { backgroundFile } : {}),
    ...(exclude !== undefined ? { exclude } : {}),
    ...(rule !== undefined ? { rule } : {}),
    ...(output !== undefined ? { output } : {}),
    ...(resume !== undefined ? { resume } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(provider !== undefined ? { provider } : {}),
    ...(concurrency !== undefined ? { concurrency } : {}),
    ...(timeout !== undefined ? { timeout } : {}),
    ...(maxTokens !== undefined ? { maxTokens } : {}),
    ...(maxTokensBudget !== undefined ? { maxTokensBudget } : {}),
    ...(sarif !== undefined ? { sarif } : {}),
    ...(saveMd !== undefined ? { saveMd } : {}),
    ...(maxTools !== undefined ? { maxTools } : {}),
    ...(maxGitProcs !== undefined ? { maxGitProcs } : {}),
    ...(boolFlag(flags, "preview") ? { preview: true } : {}),
    ...(batch === "none" || batch === "by-language" || batch === "by-directory" ? { batch } : {}),
    ...(boolFlag(flags, "noPlan") ? { noPlan: true } : {}),
    ...(boolFlag(flags, "noDedup") ? { noDedup: true } : {}),
    ...(boolFlag(flags, "noSummary") ? { noSummary: true } : {}),
  };
}

export interface FixFlagParams extends ReviewParams {
  path?: string;
  scan?: boolean;
  dryRun?: boolean;
  includeLowConfidence?: boolean;
}

export function fixParamsFrom(flags: ParsedFlags["flags"]): FixFlagParams {
  const path = stringFlag(flags, "path");
  return {
    ...reviewParamsFrom(flags),
    ...(path !== undefined ? { path } : {}),
    ...(boolFlag(flags, "scan") ? { scan: true } : {}),
    ...(boolFlag(flags, "dryRun") ? { dryRun: true } : {}),
    ...(boolFlag(flags, "includeLowConfidence") ? { includeLowConfidence: true } : {}),
  };
}

export interface LoopFlagParams extends ReviewParams {
  mode?: "review" | "scan";
  path?: string;
  maxRounds?: number;
  stopOnClean?: boolean;
  includeLowConfidence?: boolean;
}

export function loopParamsFrom(flags: ParsedFlags["flags"]): LoopFlagParams {
  const mode = stringFlag(flags, "mode");
  const path = stringFlag(flags, "path");
  const maxRounds = numberFlag(flags, "maxRounds");
  return {
    ...reviewParamsFrom(flags),
    // `--scan` is shared with fix; here it selects the finding source.
    ...(boolFlag(flags, "scan") && mode === undefined ? { mode: "scan" as const } : {}),
    ...(mode === "scan" || mode === "review" ? { mode } : {}),
    ...(path !== undefined ? { path } : {}),
    ...(maxRounds !== undefined ? { maxRounds } : {}),
    ...(boolFlag(flags, "noStopOnClean") ? { stopOnClean: false } : {}),
    ...(boolFlag(flags, "includeLowConfidence") ? { includeLowConfidence: true } : {}),
  };
}

export function prParamsFrom(flags: ParsedFlags["flags"]): Omit<PrActionParams, "ref"> {
  const background = stringFlag(flags, "background");
  const backgroundFile = stringFlag(flags, "backgroundFile");
  const repo = stringFlag(flags, "repo");
  const concurrency = numberFlag(flags, "concurrency");
  const timeout = numberFlag(flags, "timeout");
  const effort = stringFlag(flags, "effort");
  const model = stringFlag(flags, "model");
  const provider = stringFlag(flags, "provider");
  const exclude = stringFlag(flags, "exclude");
  const resume = stringFlag(flags, "resume");
  const rule = stringFlag(flags, "rule");
  const maxGitProcs = numberFlag(flags, "maxGitProcs");
  const output = stringFlag(flags, "output");
  return {
    ...(boolFlag(flags, "post") ? { post: true } : {}),
    ...(background !== undefined ? { background } : {}),
    ...(backgroundFile !== undefined ? { backgroundFile } : {}),
    ...(repo !== undefined ? { repo } : {}),
    ...(concurrency !== undefined ? { concurrency } : {}),
    ...(timeout !== undefined ? { timeout } : {}),
    ...(effort === "low" || effort === "medium" || effort === "high" ? { effort } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(provider !== undefined ? { provider } : {}),
    ...(exclude !== undefined ? { exclude } : {}),
    ...(resume !== undefined ? { resume } : {}),
    ...(rule !== undefined ? { rule } : {}),
    ...(maxGitProcs !== undefined ? { maxGitProcs } : {}),
    ...(output !== undefined ? { output } : {}),
  };
}

/**
 * Table flags a mapper intentionally does not return. `reason` explains where the
 * flag goes instead; `reject` is the readable error shown when the value cannot be
 * honoured at all. tests/flags.test.ts fails if a table flag is neither mapped nor
 * listed here, so a new flag cannot be silently dropped.
 */
export interface FlagExemption {
  reason: string;
  reject?: string;
}

const REVIEW_DISPATCH: Record<string, FlagExemption> = {
  confidence: { reason: "read by dispatchCommand as the finding filter" },
  confidenceAll: { reason: "translated into --confidence all by dispatchCommand" },
  interactive: { reason: "read by dispatchCommand as the findings navigator toggle" },
  noInteractive: { reason: "read by dispatchCommand to disable the navigator toggle" },
};

export const FLAG_EXEMPTIONS: Record<string, Record<string, FlagExemption>> = {
  review: REVIEW_DISPATCH,
  scan: {
    ...REVIEW_DISPATCH,
    from: {
      reason: "scan covers whole files, not a ref range",
      reject:
        "--from is not supported by /ocr-scan; it scans whole files. Use /ocr-review for a ref range.",
    },
    to: {
      reason: "scan covers whole files, not a ref range",
      reject:
        "--to is not supported by /ocr-scan; it scans whole files. Use /ocr-review for a ref range.",
    },
    commit: {
      reason: "scan covers whole files, not a single commit",
      reject:
        "--commit is not supported by /ocr-scan; it scans whole files. Use /ocr-review --commit.",
    },
    effort: {
      reason: "ocr scan has no effort preset",
      reject: "--effort is not supported by /ocr-scan; use /ocr-review or /ocr-loop instead.",
    },
  },
  fix: {
    ...REVIEW_DISPATCH,
    sarif: {
      reason: "fix writes edits; exports belong to the review/scan surfaces",
      reject: "--sarif is not supported by /ocr-fix; run /ocr-review --sarif after fixing.",
    },
    saveMd: {
      reason: "fix writes edits; exports belong to the review/scan surfaces",
      reject: "--save-md is not supported by /ocr-fix; run /ocr-review --save-md after fixing.",
    },
  },
  loop: {
    ...REVIEW_DISPATCH,
    sarif: {
      reason: "loop writes edits; exports belong to the review/scan surfaces",
      reject: "--sarif is not supported by /ocr-loop; run /ocr-review --sarif after the loop.",
    },
    saveMd: {
      reason: "loop writes edits; exports belong to the review/scan surfaces",
      reject: "--save-md is not supported by /ocr-loop; run /ocr-review --save-md after the loop.",
    },
    noStopOnClean: { reason: "inverted into stopOnClean by loopParamsFrom" },
    scan: { reason: "translated into mode=scan by loopParamsFrom" },
  },
  pr: {
    ...REVIEW_DISPATCH,
    from: {
      reason: "the PR/MR ref determines the range",
      reject: "--from is not supported by /ocr-pr; the PR/MR number or URL determines the range.",
    },
    to: {
      reason: "the PR/MR ref determines the range",
      reject: "--to is not supported by /ocr-pr; the PR/MR number or URL determines the range.",
    },
    commit: {
      reason: "the PR/MR ref determines the range",
      reject: "--commit is not supported by /ocr-pr; the PR/MR number or URL determines the range.",
    },
  },
  delegate: {
    confidence: { reason: "read by dispatchCommand as the finding filter" },
    confidenceAll: { reason: "translated into --confidence all by dispatchCommand" },
    concurrency: {
      reason: "delegate only runs deterministic ocr discovery",
      reject:
        "--concurrency is not supported by /ocr-review-delegate; the review runs on this session's model.",
    },
    timeout: {
      reason: "delegate only runs deterministic ocr discovery",
      reject:
        "--timeout is not supported by /ocr-review-delegate; the review runs on this session's model.",
    },
    effort: {
      reason: "delegate only runs deterministic ocr discovery",
      reject:
        "--effort is not supported by /ocr-review-delegate; the review runs on this session's model.",
    },
    model: {
      reason: "the review uses this session's model",
      reject:
        "--model is not supported by /ocr-review-delegate; the review runs on this session's model.",
    },
    provider: {
      reason: "the review uses this session's provider",
      reject:
        "--provider is not supported by /ocr-review-delegate; the review runs on this session's model.",
    },
    resume: {
      reason: "delegate has no ocr session to resume",
      reject: "--resume is not supported by /ocr-review-delegate; it has no review session.",
    },
    output: {
      reason: "delegate returns a packet, not ocr JSON",
      reject:
        "--output is not supported by /ocr-review-delegate; it returns the review packet inline.",
    },
    interactive: {
      reason: "delegate returns a packet for this session's model",
      reject: "--interactive is not supported by /ocr-review-delegate.",
    },
    noInteractive: {
      reason: "delegate returns a packet for this session's model",
      reject: "--no-interactive is not supported by /ocr-review-delegate.",
    },
  },
};

/** Errors for flags a command's table accepts only to explain why they cannot be used. */
export function unsupportedFlagErrors(command: string, flags: ParsedFlags["flags"]): string[] {
  const exemptions = FLAG_EXEMPTIONS[command];
  if (exemptions === undefined) return [];
  const errors: string[] = [];
  for (const [key, exemption] of Object.entries(exemptions)) {
    if (exemption.reject !== undefined && flags[key] !== undefined) errors.push(exemption.reject);
  }
  return errors;
}
