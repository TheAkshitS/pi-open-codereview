/**
 * Stateful multi-round `ocr_fix` and `ocr_loop` integration tests.
 *
 * Uses a real temp git repository, real file mutations on disk, and
 * `FAKE_OCR_SEQUENCE_DIR` to drive deterministic multi-round convergence.
 */

import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vite-plus/test";
import openCodeReviewExtension from "../src/index.ts";
import { nodeHost, readFakeOcrArgvLog, useFakeOcr } from "./helpers.ts";

const run = promisify(execFile);

interface ToolLike {
  name: string;
  execute: (
    id: string,
    params: Record<string, unknown>,
    signal: AbortSignal | undefined,
    onUpdate: unknown,
    ctx: unknown,
  ) => Promise<{
    content: { type: string; text: string }[];
    details: Record<string, unknown>;
    isError: boolean;
  }>;
}

function registerTools(): Map<string, ToolLike> {
  const tools = new Map<string, ToolLike>();
  const pi = {
    exec: nodeHost.exec.bind(nodeHost),
    registerTool(tool: ToolLike) {
      tools.set(tool.name, tool);
    },
    registerCommand() {},
    on() {
      return undefined;
    },
    sendMessage() {},
  } as unknown as ExtensionAPI;
  openCodeReviewExtension(pi);
  return tools;
}

function makeCtx(cwd: string, confirmResult = true) {
  return {
    cwd,
    ui: {
      setStatus() {},
      notify() {},
      setWidget() {},
      setEditorText() {},
      async select() {
        return undefined;
      },
      async confirm() {
        return confirmResult;
      },
    },
  };
}

async function initBuggyRepo(dir: string): Promise<void> {
  await mkdir(join(dir, "src"), { recursive: true });
  await run("git", ["init", "-q"], { cwd: dir });
  await run("git", ["config", "user.email", "ocr@example.com"], { cwd: dir });
  await run("git", ["config", "user.name", "OCR Test"], { cwd: dir });
  await writeFile(
    join(dir, "src", "auth.js"),
    "export function login(u, p) {\n  return u === p;\n}\n",
    "utf8",
  );
  await run("git", ["add", "-A"], { cwd: dir });
  await run("git", ["commit", "-qm", "init"], { cwd: dir });
  await writeFile(
    join(dir, "src", "auth.js"),
    "export function login(u, p) {\n  return true;\n}\n",
    "utf8",
  );
}

const roundOneWithFix = {
  session_id: "11111111-1111-1111-1111-111111111111",
  comments: [
    {
      path: "src/auth.js",
      start_line: 2,
      end_line: 2,
      severity: "critical",
      category: "security",
      content: "Login bypass always returns true.",
      existing_code: "  return true;",
      suggestion_code: "  return u === p;",
    },
  ],
  summary: { files_reviewed: 1, total_comments: 1 },
};

const roundClean = {
  session_id: "22222222-2222-2222-2222-222222222222",
  comments: [],
  summary: { files_reviewed: 1, total_comments: 0 },
};

const roundRemainingNonFixable = {
  session_id: "33333333-3333-3333-3333-333333333333",
  comments: [
    {
      path: "src/auth.js",
      start_line: 1,
      end_line: 1,
      severity: "high",
      category: "security",
      content: "Consider constant-time comparison for credentials.",
    },
  ],
  summary: { files_reviewed: 1, total_comments: 1 },
};

describe("stateful ocr_fix and ocr_loop E2E", () => {
  const tempDirs: string[] = [];

  async function makeTempDir(prefix: string): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("plans without mutating disk, then applies fix and preserves file mode", async () => {
    const repo = await makeTempDir("ocr-e2e-fix-repo-");
    const seqDir = await makeTempDir("ocr-e2e-fix-seq-");
    await initBuggyRepo(repo);
    const authFile = join(repo, "src", "auth.js");
    await chmod(authFile, 0o640);
    await writeFile(join(seqDir, "round-1.json"), JSON.stringify(roundOneWithFix), "utf8");

    const restore = useFakeOcr("auto", undefined, { sequenceDir: seqDir });
    try {
      const tools = registerTools();
      const fix = tools.get("ocr_fix");
      const before = await readFile(authFile, "utf8");

      const plan = await fix?.execute("fix-plan", {}, undefined, undefined, makeCtx(repo, true));
      expect(plan?.isError).toBe(false);
      expect(await readFile(authFile, "utf8")).toBe(before);

      const applied = await fix?.execute(
        "fix-apply",
        { apply: true },
        undefined,
        undefined,
        makeCtx(repo, true),
      );
      expect(applied?.isError).toBe(false);
      const after = await readFile(authFile, "utf8");
      expect(after).toContain("return u === p;");
      expect(after).not.toContain("return true;");
      expect((await stat(authFile)).mode & 0o777).toBe(0o640);
    } finally {
      restore();
    }
  });

  it("applies fixes against `--repo` checkout, leaving identically named file in cwd untouched", async () => {
    const cwdRepo = await makeTempDir("ocr-e2e-cwd-");
    const targetRepo = await makeTempDir("ocr-e2e-target-");
    const seqDir = await makeTempDir("ocr-e2e-repo-seq-");
    await initBuggyRepo(cwdRepo);
    await initBuggyRepo(targetRepo);
    await writeFile(join(seqDir, "round-1.json"), JSON.stringify(roundOneWithFix), "utf8");

    const restore = useFakeOcr("auto", undefined, { sequenceDir: seqDir });
    try {
      const tools = registerTools();
      const fix = tools.get("ocr_fix");
      const out = await fix?.execute(
        "fix-other-repo",
        { repo: targetRepo, apply: true },
        undefined,
        undefined,
        makeCtx(cwdRepo, true),
      );
      expect(out?.isError).toBe(false);
      expect(await readFile(join(targetRepo, "src", "auth.js"), "utf8")).toContain(
        "return u === p;",
      );
      expect(await readFile(join(cwdRepo, "src", "auth.js"), "utf8")).toContain("return true;");
    } finally {
      restore();
    }
  });

  it("converges in ocr_loop: fixes on round 1, stops early on clean round 2", async () => {
    const repo = await makeTempDir("ocr-e2e-loop-clean-");
    const seqDir = await makeTempDir("ocr-e2e-loop-seq-");
    const argvLog = join(seqDir, "argv.log");
    await initBuggyRepo(repo);
    await writeFile(join(seqDir, "round-1.json"), JSON.stringify(roundOneWithFix), "utf8");
    await writeFile(join(seqDir, "round-2.json"), JSON.stringify(roundClean), "utf8");

    const restore = useFakeOcr("auto", argvLog, { sequenceDir: seqDir });
    try {
      const tools = registerTools();
      const loop = tools.get("ocr_loop");
      const out = await loop?.execute(
        "loop-clean",
        { apply: true, maxRounds: 3, stopOnClean: true },
        undefined,
        undefined,
        makeCtx(repo, true),
      );
      expect(out?.isError).toBe(false);
      expect(await readFile(join(repo, "src", "auth.js"), "utf8")).toContain("return u === p;");

      const reviewCalls = (await readFakeOcrArgvLog(argvLog)).filter(
        (entry) => entry.argv[0] === "review",
      );
      expect(reviewCalls).toHaveLength(2);
    } finally {
      restore();
    }
  });

  it("stops at maxRounds when non-fixable findings remain and preserves --output", async () => {
    const repo = await makeTempDir("ocr-e2e-loop-cap-");
    const seqDir = await makeTempDir("ocr-e2e-loop-cap-seq-");
    const outFile = join(repo, "final-loop.json");
    await initBuggyRepo(repo);
    await writeFile(join(seqDir, "round-1.json"), JSON.stringify(roundOneWithFix), "utf8");
    await writeFile(join(seqDir, "round-2.json"), JSON.stringify(roundRemainingNonFixable), "utf8");

    const restore = useFakeOcr("auto", undefined, { sequenceDir: seqDir });
    try {
      const tools = registerTools();
      const loop = tools.get("ocr_loop");
      const out = await loop?.execute(
        "loop-cap",
        { apply: true, maxRounds: 2, output: outFile },
        undefined,
        undefined,
        makeCtx(repo, true),
      );
      expect(out?.isError).toBe(false);
      expect(out?.content[0]?.text).toMatch(/constant-time|remaining/iu);
      expect(existsSync(outFile)).toBe(true);
      const saved = JSON.parse(await readFile(outFile, "utf8")) as { session_id: string };
      expect(saved.session_id).toBe(roundRemainingNonFixable.session_id);
    } finally {
      restore();
    }
  });
});
