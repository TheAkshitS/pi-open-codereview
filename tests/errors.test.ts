import { describe, expect, it } from "vite-plus/test";
import { mkdtemp, readFile, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { probeGit, probeOcr, runOcr, runOcrJson } from "../src/cli.ts";
import { failureFromRun } from "../src/modes.ts";
import { OcrError, type ExecHost } from "../src/types.ts";
import { hostReturning, hostThrowing } from "./helpers.ts";

describe("missing binaries", () => {
  it("turns a spawn ENOENT into an actionable install error", async () => {
    const host = hostThrowing("spawn ocr ENOENT");
    const error = await runOcr(host, ["review"], { cwd: "/tmp" }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(OcrError);
    expect((error as OcrError).kind).toBe("missing-binary");
    expect((error as OcrError).hint).toContain("npm i -g @alibaba-group/open-code-review");
  });

  it("probeOcr reports unavailability instead of throwing", async () => {
    const probe = await probeOcr(hostThrowing("spawn ocr ENOENT"), "/tmp");
    expect(probe.available).toBe(false);
    expect(probe.message).toBeDefined();
  });

  it("probeGit enforces >= 2.41", async () => {
    const old = await probeGit(hostReturning({ stdout: "git version 2.40.1\n" }), "/tmp");
    expect(old.available).toBe(true);
    expect(old.supported).toBe(false);
    expect(old.message).toContain("2.41");

    const older = await probeGit(hostReturning({ stdout: "git version 1.9.0\n" }), "/tmp");
    expect(older.supported).toBe(false);

    const fine = await probeGit(
      hostReturning({ stdout: "git version 2.54.0 (Apple Git-157)\n" }),
      "/tmp",
    );
    expect(fine.supported).toBe(true);
  });
});

describe("non-zero exits", () => {
  it("records code, stderr and session id without throwing", async () => {
    const host = hostReturning({
      code: 1,
      stderr:
        "interrupted\nSession: 123e4567-e89b-12d3-a456-426614174000 (retry with: --resume 123e4567-e89b-12d3-a456-426614174000)",
    });
    const result = await runOcr(host, ["review"], { cwd: "/tmp" });
    expect(result.ok).toBe(false);
    expect(result.code).toBe(1);
    expect(result.sessionId).toBe("123e4567-e89b-12d3-a456-426614174000");
    const error = failureFromRun(result, "ocr review");
    expect(error.kind).toBe("exit");
    expect(error.hint).toContain("--resume 123e4567-e89b-12d3-a456-426614174000");
  });

  it("labels a killed run as a timeout and mentions truncation", () => {
    const error = failureFromRun(
      {
        ok: false,
        code: 143,
        stdout: "",
        stderr: "killed",
        args: ["review"],
        truncated: true,
        killed: true,
        durationMs: 30_000,
      },
      "ocr review",
    );
    expect(error.kind).toBe("timeout");
    expect(error.message).toContain("interrupted");
    expect(error.message).toContain("truncated");
  });
});

describe("JSON output handling", () => {
  it("reads JSON from the --output file, not stdout", async () => {
    const host: ExecHost = {
      async exec(_command, args) {
        const file = args[args.indexOf("--output") + 1];
        if (file === undefined) throw new Error("no output path");
        const { writeFile } = await import("node:fs/promises");
        await writeFile(file, JSON.stringify({ status: "success", comments: [] }), "utf8");
        return { stdout: "progress only", stderr: "", code: 0 };
      },
    };
    const run = await runOcrJson(host, (out) => ["review", "--format", "json", "--output", out], {
      cwd: "/tmp",
    });
    expect(run.json).toEqual({ status: "success", comments: [] });
    expect(run.outputKept).toBe(false);
  });

  it("keeps and returns a caller-supplied output path", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ocr-out-"));
    const output = join(dir, "review.json");
    const host: ExecHost = {
      async exec(_command, args) {
        const file = args[args.indexOf("--output") + 1];
        if (file === undefined) throw new Error("no output path");
        const { writeFile } = await import("node:fs/promises");
        await writeFile(file, '{"status":"success","comments":[]}', "utf8");
        return { stdout: "", stderr: "", code: 0 };
      },
    };
    const run = await runOcrJson(host, (out) => ["review", "--output", out], {
      cwd: "/tmp",
      output,
    });
    expect(run.outputKept).toBe(true);
    expect(run.outputFile).toBe(output);
  });

  it("falls back to stdout when the output file is missing", async () => {
    const host = hostReturning({ stdout: '{"status":"success","comments":[]}' });
    const run = await runOcrJson(host, (out) => ["review", "--output", out], { cwd: "/tmp" });
    expect(run.json).toEqual({ status: "success", comments: [] });
  });

  it("ignores a pre-existing output file the run never touched", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ocr-out-"));
    const output = join(dir, "review.json");
    await writeFile(output, '{"status":"stale"}', "utf8");
    const host = hostReturning({ stdout: '{"status":"fresh","comments":[]}' });
    const run = await runOcrJson(host, (out) => ["review", "--output", out], {
      cwd: "/tmp",
      output,
    });
    expect(run.json).toEqual({ status: "fresh", comments: [] });
  });

  it("does not delete a caller-supplied output file when the run fails", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ocr-out-"));
    const output = join(dir, "review.json");
    await writeFile(output, '{"status":"previous"}', "utf8");
    const host = hostReturning({ stdout: "", stderr: "boom", code: 1 });
    const run = await runOcrJson(host, (out) => ["review", "--output", out], {
      cwd: "/tmp",
      output,
    });
    expect(run.result.ok).toBe(false);
    expect(await readFile(output, "utf8")).toBe('{"status":"previous"}');
  });

  it("falls back to stdout when a rewritten file keeps its old mtime", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ocr-out-"));
    const output = join(dir, "review.json");
    await writeFile(output, '{"status":"stale"}', "utf8");
    // Pin a whole-second mtime so the rewrite below can restore exactly the same value.
    await utimes(output, 1_700_000_000, 1_700_000_000);
    const host: ExecHost = {
      async exec(_command, args) {
        const file = args[args.indexOf("--output") + 1];
        if (file === undefined) throw new Error("no output path");
        await writeFile(file, '{"status":"written-but-same-mtime"}', "utf8");
        // A coarse filesystem clock can leave mtime unchanged; the runner must
        // treat that as stale and use stdout rather than trust the file blindly.
        await utimes(file, 1_700_000_000, 1_700_000_000);
        return { stdout: '{"status":"stdout-fallback","comments":[]}', stderr: "", code: 0 };
      },
    };
    const run = await runOcrJson(host, (out) => ["review", "--output", out], {
      cwd: "/tmp",
      output,
    });
    expect(run.json).toEqual({ status: "stdout-fallback", comments: [] });
  });

  it("throws a parse error with a snippet for unparseable output", async () => {
    const host = hostReturning({ stdout: "totally not json" });
    const error = await runOcrJson(host, (out) => ["review", "--output", out], {
      cwd: "/tmp",
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(OcrError);
    expect((error as OcrError).kind).toBe("parse");
    expect((error as OcrError).message).toContain("totally not json");
  });
});
