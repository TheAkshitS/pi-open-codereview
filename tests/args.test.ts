import { describe, expect, it } from "vite-plus/test";
import {
  buildConfigSetArgs,
  buildDelegatePreviewArgs,
  buildDelegateRuleArgs,
  buildReviewArgs,
  buildRulesCheckArgs,
  buildScanArgs,
  buildViewerArgs,
  parseVersion,
  versionAtLeast,
} from "../src/cli.ts";
import type { BatchStrategy } from "../src/cli.ts";
import type { FlagTable } from "../src/args.ts";
import { inferSubcommand, LOOP_FLAGS, parseFlags, tokenize } from "../src/args.ts";
import { OcrError } from "../src/types.ts";

describe("buildReviewArgs", () => {
  it("always requests JSON with agent audience", () => {
    expect(buildReviewArgs({})).toEqual(["review", "--format", "json", "--audience", "agent"]);
  });

  it("maps every scope and tuning flag to structured args", () => {
    const args = buildReviewArgs({
      from: "main",
      to: "origin/feature/x",
      background: "fix auth bypass",
      backgroundFile: "docs/context.md",
      repo: ".",
      concurrency: 4,
      timeout: 20,
      effort: "high",
      model: "claude-opus-4-6",
      provider: "anthropic",
      exclude: "**/generated/*",
      resume: "8a2e2b5d-f1e0-479e-8ea6-b7f531107281",
      rule: ".opencodereview/rule.json",
      analysis: true,
      maxTokens: 1000,
      maxTokensBudget: 5000,
      maxTools: 6,
      maxGitProcs: 8,
      noFilter: true,
    });
    expect(args).toContain("--from");
    expect(args[args.indexOf("--from") + 1]).toBe("main");
    expect(args[args.indexOf("--to") + 1]).toBe("origin/feature/x");
    expect(args[args.indexOf("--effort") + 1]).toBe("high");
    expect(args[args.indexOf("--concurrency") + 1]).toBe("4");
    expect(args[args.indexOf("--timeout") + 1]).toBe("20");
    expect(args[args.indexOf("--resume") + 1]).toBe("8a2e2b5d-f1e0-479e-8ea6-b7f531107281");
    expect(args).toContain("--analysis");
    expect(args).toContain("--no-filter");
    expect(args[args.length - 1]).toBe("agent");
  });

  it("rejects commit combined with from/to", () => {
    expect(() => buildReviewArgs({ commit: "HEAD", from: "main" })).toThrow(OcrError);
  });

  it("rejects option-injection attempts in refs", () => {
    for (const from of ["--output=/tmp/x", "main; rm -rf /", "a b", "$(whoami)"]) {
      expect(() => buildReviewArgs({ from })).toThrow(OcrError);
    }
  });

  it("rejects values that look like flags", () => {
    expect(() => buildReviewArgs({ repo: "--repo=/etc" })).toThrow(OcrError);
    expect(() => buildReviewArgs({ output: "-o" })).toThrow(OcrError);
  });

  it("rejects invalid effort and out-of-range numbers", () => {
    expect(() => buildReviewArgs({ effort: "extreme" as never })).toThrow(OcrError);
    expect(() => buildReviewArgs({ concurrency: 0 })).toThrow(OcrError);
    expect(() => buildReviewArgs({ timeout: 9999 })).toThrow(OcrError);
  });

  it("writes to the runner-provided output file", () => {
    const args = buildReviewArgs({ output: "user.json" }, "/tmp/runner.json");
    expect(args[args.indexOf("--output") + 1]).toBe("/tmp/runner.json");
  });

  it("adds preview without any LLM-only flags", () => {
    expect(buildReviewArgs({ preview: true })).toContain("--preview");
  });
});

describe("buildScanArgs", () => {
  it("supports path scoping and scan-only flags", () => {
    const args = buildScanArgs({ path: "src,lib", preview: true, noPlan: true, concurrency: 2 });
    expect(args[0]).toBe("scan");
    expect(args[args.indexOf("--path") + 1]).toBe("src,lib");
    expect(args).toContain("--preview");
    expect(args).toContain("--no-plan");
  });

  it("rejects an empty path entry", () => {
    expect(() => buildScanArgs({ path: "src,,lib" })).toThrow(OcrError);
  });

  it("passes the batch strategy through and rejects unknown ones", () => {
    const args = buildScanArgs({ batch: "by-language" });
    expect(args[args.indexOf("--batch") + 1]).toBe("by-language");
    expect(buildScanArgs({})).not.toContain("--batch");
    expect(() => buildScanArgs({ batch: "by-size" as BatchStrategy })).toThrow(OcrError);
  });
});

describe("delegate args", () => {
  it("builds deterministic preview args", () => {
    expect(buildDelegatePreviewArgs({ from: "main" })).toEqual([
      "delegate",
      "preview",
      "--from",
      "main",
      "--format",
      "json",
    ]);
  });

  it("puts paths after -- so flags cannot be injected", () => {
    const args = buildDelegateRuleArgs(["a.ts", "src/b.ts"], {});
    expect(args.slice(0, 3)).toEqual(["delegate", "rule", "--format"]);
    expect(args[args.indexOf("--") + 1]).toBe("a.ts");
    expect(() => buildDelegateRuleArgs([], {})).toThrow(OcrError);
    expect(() => buildDelegateRuleArgs(["--repo=/"], {})).toThrow(OcrError);
  });
});

describe("other builders", () => {
  it("validates config keys and viewer enums", () => {
    expect(buildConfigSetArgs("providers.openai.url", "https://x/v1")).toEqual([
      "config",
      "set",
      "providers.openai.url",
      "https://x/v1",
    ]);
    expect(() => buildConfigSetArgs("bad key", "x")).toThrow(OcrError);
    expect(() => buildConfigSetArgs("a.b", "-sk-live-123")).toThrow(/must not start with/u);
    try {
      buildConfigSetArgs("a.b", "-sk-live-123");
    } catch (error) {
      expect((error as Error).message).not.toContain("sk-live-123");
    }
    expect(buildViewerArgs({ addr: "localhost:5483", open: "never" })).toEqual([
      "viewer",
      "--addr",
      "localhost:5483",
      "--open",
      "never",
    ]);
    expect(() => buildViewerArgs({ open: "sometimes" })).toThrow(OcrError);
    expect(buildRulesCheckArgs("src/a.ts", { repo: "." })).toEqual([
      "rules",
      "check",
      "src/a.ts",
      "--repo",
      ".",
    ]);
  });
});

describe("git version gating", () => {
  it("parses Apple git version strings", () => {
    const version = parseVersion("git version 2.54.0 (Apple Git-157)");
    expect(version).toEqual({ major: 2, minor: 54, patch: 0 });
  });

  it("compares numerically, not lexically", () => {
    expect(
      versionAtLeast({ major: 2, minor: 41, patch: 0 }, { major: 2, minor: 41, patch: 0 }),
    ).toBe(true);
    expect(
      versionAtLeast({ major: 2, minor: 40, patch: 9 }, { major: 2, minor: 41, patch: 0 }),
    ).toBe(false);
    expect(
      versionAtLeast({ major: 10, minor: 0, patch: 0 }, { major: 2, minor: 41, patch: 0 }),
    ).toBe(true);
    expect(
      versionAtLeast({ major: 2, minor: 100, patch: 0 }, { major: 2, minor: 41, patch: 0 }),
    ).toBe(true);
  });
});

const NUMBER_TABLE: FlagTable = {
  "--concurrency": { key: "concurrency", type: "number" },
  "--timeout": { key: "timeout", type: "number" },
  "--repo": { key: "repo", type: "string" },
};

describe("parseFlags", () => {
  it("does not swallow the flag that follows a missing value", () => {
    const parsed = parseFlags(["--timeout", "--repo", "x"], NUMBER_TABLE);

    expect(parsed.errors).toEqual(["Flag --timeout needs a value"]);
    expect(parsed.flags.repo).toBe("x");
  });

  it("rejects an empty inline value instead of reading it as 0", () => {
    const parsed = parseFlags(["--concurrency="], NUMBER_TABLE);

    expect(parsed.errors).toEqual(["Flag --concurrency needs a value"]);
    expect(parsed.flags.concurrency).toBeUndefined();
  });

  it("rejects number syntax that is not an integer literal", () => {
    expect(parseFlags(["--concurrency", "1e3"], NUMBER_TABLE).errors).toEqual([
      'Flag --concurrency needs an integer; got "1e3"',
    ]);
  });

  it("treats a negative integer as a value, not as a flag", () => {
    expect(parseFlags(["--concurrency", "-1"], NUMBER_TABLE).flags.concurrency).toBe(-1);
  });

  it("treats everything after -- as a positional", () => {
    const parsed = parseFlags(["review", "--", "--from", "src/a.ts"], NUMBER_TABLE);

    expect(parsed.positionals).toEqual(["review", "--from", "src/a.ts"]);
    expect(parsed.errors).toEqual([]);
  });

  it("keeps the no* prefix in the stored key", () => {
    expect(parseFlags(["--no-stop-on-clean"], LOOP_FLAGS).flags.noStopOnClean).toBe(true);
  });
});

describe("tokenize", () => {
  it("reports an unterminated quote instead of silently accepting it", () => {
    const errors: string[] = [];

    expect(tokenize('review --exclude "src/**', errors)).toEqual(["review", "--exclude", "src/**"]);
    expect(errors).toEqual(['Unterminated " quote in: review --exclude "src/**']);
  });
});

describe("scan tuning flags are not dropped", () => {
  it("forwards budgets, max git procs and the no-* switches", () => {
    const args = buildScanArgs({
      maxTokens: 100,
      maxTokensBudget: 200,
      maxTools: 3,
      maxGitProcs: 4,
      noDedup: true,
      noSummary: true,
    });

    expect(args[args.indexOf("--max-tokens") + 1]).toBe("100");
    expect(args[args.indexOf("--max-tokens-budget") + 1]).toBe("200");
    expect(args[args.indexOf("--max-tools") + 1]).toBe("3");
    expect(args[args.indexOf("--max-git-procs") + 1]).toBe("4");
    expect(args).toContain("--no-dedup");
    expect(args).toContain("--no-summary");
  });

  it("forwards background-file", () => {
    const args = buildScanArgs({ backgroundFile: "docs/context.md" });

    expect(args[args.indexOf("--background-file") + 1]).toBe("docs/context.md");
  });
});

describe("inferSubcommand", () => {
  it("routes on intent rather than on words that appear in review prompts", () => {
    expect(inferSubcommand("review the model loading code")).toBe("review");
    expect(inferSubcommand("fix the provider cache")).toBe("fix");
    expect(inferSubcommand("which rule applies to this diff")).toBe("review");
  });

  it("recognises a bare PR or MR reference", () => {
    expect(inferSubcommand("open a pr for this branch")).toBe("pr");
    expect(inferSubcommand("summarise the merge request")).toBe("pr");
  });
});
