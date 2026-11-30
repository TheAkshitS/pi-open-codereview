import { describe, expect, it } from "vite-plus/test";
import {
  buildDelegatePreviewArgs,
  buildDelegateRuleArgs,
  probeOcr,
  runOcr,
  runOcrJson,
} from "../src/cli.ts";
import { failureFromRun, redactErrorText, type ReviewOutcome } from "../src/modes.ts";
import { summarizeReview } from "../src/ui.ts";
import type { ExecHost, ParsedReview, RunResult } from "../src/types.ts";
import { hostReturning } from "./helpers.ts";

function runResult(overrides: Partial<RunResult>): RunResult {
  return {
    ok: false,
    code: 1,
    stdout: "",
    stderr: "",
    args: ["review"],
    truncated: false,
    killed: false,
    durationMs: 1200,
    ...overrides,
  };
}

describe("ocr version contract", () => {
  it("accepts the supported range", async () => {
    const probe = await probeOcr(
      hostReturning({ stdout: "open-code-review 1.14.4 darwin/arm64\n" }),
      "/tmp",
    );
    expect(probe.available).toBe(true);
    expect(probe.supported).toBe(true);
  });

  it("rejects an older minor with the supported range", async () => {
    const probe = await probeOcr(hostReturning({ stdout: "open-code-review 1.13.9\n" }), "/tmp");
    expect(probe.supported).toBe(false);
    expect(probe.message).toContain(">=1.14 <2");
  });

  it("rejects 2.x instead of assuming its JSON is compatible", async () => {
    const probe = await probeOcr(hostReturning({ stdout: "open-code-review 2.0.0\n" }), "/tmp");
    expect(probe.available).toBe(true);
    expect(probe.supported).toBe(false);
  });
});

describe("delegate JSON capture", () => {
  it("keeps delegate on stdout; 1.14 has no --output/--audience there", () => {
    const preview = buildDelegatePreviewArgs({});
    expect(preview).toEqual(["delegate", "preview", "--format", "json"]);
    expect(preview).not.toContain("--output");
    expect(preview).not.toContain("--audience");

    const rules = buildDelegateRuleArgs(["src/a.ts"], {});
    expect(rules).toContain("--format");
    expect(rules).not.toContain("--output");
    expect(rules).not.toContain("--audience");
    expect(rules).toContain("--");
  });
});

describe("audience and progress", () => {
  it("requests the human audience only when streaming progress", async () => {
    const run = async (streaming: boolean): Promise<string> => {
      let argv: string[] = [];
      const host: ExecHost = {
        async exec(_command, args) {
          argv = args;
          return { stdout: "{}", stderr: "", code: 0 };
        },
      };
      await runOcrJson(
        host,
        (outputFile, audience) => ["review", "--audience", audience, "--output", outputFile],
        {
          cwd: "/tmp",
          ...(streaming ? { onStderrLine: () => undefined } : {}),
        },
      );
      return argv[argv.indexOf("--audience") + 1] as string;
    };
    expect(await run(true)).toBe("human");
    expect(await run(false)).toBe("agent");
  });
});

describe("failure classification", () => {
  it("reports a caller abort as cancelled, not a timeout", () => {
    const error = failureFromRun(
      runResult({ cancelled: true, killed: true, code: 130 }),
      "ocr review",
    );
    expect(error.kind).toBe("cancelled");
    expect(error.message).toContain("cancelled");
  });

  it("keeps a real timeout as timeout", () => {
    const error = failureFromRun(runResult({ killed: true, code: 143 }), "ocr review");
    expect(error.kind).toBe("timeout");
  });

  it("marks a run aborted by its signal as cancelled at the runner", async () => {
    const controller = new AbortController();
    controller.abort();
    const host: ExecHost = {
      async exec() {
        throw new Error("The operation was aborted");
      },
    };
    const result = await runOcr(host, ["review"], { cwd: "/tmp", signal: controller.signal });
    expect(result.cancelled).toBe(true);
    expect(result.code).toBe(130);
    expect(failureFromRun(result, "ocr review").kind).toBe("cancelled");
  });
});

describe("error redaction", () => {
  it("removes key-shaped and assignment-shaped secrets", () => {
    const text = redactErrorText(
      "auth failed: api_key=sk-abcdef123456 and token: hunter2 plus ghp_abcdef123456",
    );
    expect(text).not.toContain("sk-abcdef123456");
    expect(text).not.toContain("hunter2");
    expect(text).not.toContain("ghp_abcdef123456");
    expect(text).toContain("***redacted***");
  });
});

describe("cost line", () => {
  function outcome(summary: ParsedReview["summary"]): ReviewOutcome {
    const parsed: ParsedReview = {
      status: "success",
      warnings: [],
      findings: [],
      raw: {},
      ...(summary !== undefined ? { summary } : {}),
    };
    return {
      parsed,
      findings: [],
      allFindings: [],
      command: ["ocr", "review"],
      elapsedMs: 1000,
      failed: false,
    };
  }

  it("shows input and output tokens separately with the budget", () => {
    const text = summarizeReview(
      outcome({
        filesReviewed: 3,
        comments: 0,
        totalTokens: 300,
        inputTokens: 200,
        outputTokens: 100,
        budgetExceeded: true,
      }),
      { budget: 250 },
    );
    expect(text).toContain("200 in / 100 out");
    expect(text).toContain("budget: 300/250");
    expect(text).toContain("budget reached");
  });

  it("falls back to a single total when the split is absent", () => {
    const text = summarizeReview(
      outcome({
        filesReviewed: 1,
        comments: 0,
        totalTokens: 42,
        inputTokens: 0,
        outputTokens: 0,
      }),
    );
    expect(text).toContain("42 tokens");
    expect(text).not.toContain("budget:");
  });
});
