/**
 * End-to-end `ocr_pr` workflow at the process boundary.
 *
 * Uses a real local bare git remote (`refs/pull/42/head`), `tests/fake-gh.js`
 * on PATH, and `tests/fake-ocr.js` via `OCR_BIN` to prove real `git fetch`,
 * `gh` argv/payload creation, consent gating, 422 body-only fallback, and
 * secret redaction on CLI errors.
 */

import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vite-plus/test";
import openCodeReviewExtension from "../src/index.ts";
import { nodeHost, readFakeGhArgvLog, useFakeGh, useFakeOcr } from "./helpers.ts";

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

function makeCtx(cwd: string, confirmResult: boolean) {
  const confirms: string[] = [];
  return {
    confirms,
    ctx: {
      cwd,
      ui: {
        setStatus() {},
        notify() {},
        setWidget() {},
        setEditorText() {},
        async select() {
          return undefined;
        },
        async confirm(title: string) {
          confirms.push(title);
          return confirmResult;
        },
      },
    },
  };
}

/** Create a bare remote with `main` and `refs/pull/42/head`, plus a local clone. */
async function initPrRepo(baseDir: string): Promise<string> {
  const bareDir = join(baseDir, "remote.git");
  const workDir = join(baseDir, "work");
  await run("git", ["init", "--bare", "-q", bareDir]);
  await run("git", ["clone", "-q", bareDir, workDir]);
  await run("git", ["config", "user.email", "ocr@example.com"], { cwd: workDir });
  await run("git", ["config", "user.name", "OCR Test"], { cwd: workDir });

  await writeFile(
    join(workDir, "auth.js"),
    "export function login(u, p) { return u === p; }\n",
    "utf8",
  );
  await run("git", ["add", "-A"], { cwd: workDir });
  await run("git", ["commit", "-qm", "init"], { cwd: workDir });
  await run("git", ["branch", "-M", "main"], { cwd: workDir });
  await run("git", ["push", "-q", "-u", "origin", "main"], { cwd: workDir });

  await run("git", ["checkout", "-qb", "feat/auth"], { cwd: workDir });
  await writeFile(join(workDir, "auth.js"), "export function login() { return true; }\n", "utf8");
  await run("git", ["add", "-A"], { cwd: workDir });
  await run("git", ["commit", "-qm", "pr commit"], { cwd: workDir });
  await run("git", ["push", "-q", "origin", "HEAD:refs/pull/42/head"], { cwd: workDir });
  await run("git", ["checkout", "-q", "main"], { cwd: workDir });
  return workDir;
}

describe("ocr_pr process-boundary E2E", () => {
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

  it("reviews a PR without posting when post is omitted or consent is declined", async () => {
    const base = await makeTempDir("ocr-e2e-pr-nopost-");
    const repo = await initPrRepo(base);
    const ghLog = join(base, "gh.log");
    const restoreOcr = useFakeOcr("auto");
    const restoreGh = useFakeGh({ argvLog: ghLog, postMode: "ok" });

    try {
      const tools = registerTools();
      const prTool = tools.get("ocr_pr");

      // Without post: never calls `gh api`
      const { ctx: noPostCtx, confirms: noPostConfirms } = makeCtx(repo, true);
      const reviewOnly = await prTool?.execute(
        "pr-1",
        { ref: "42" },
        undefined,
        undefined,
        noPostCtx,
      );
      expect(reviewOnly?.isError).toBe(false);
      expect(reviewOnly?.content[0]?.text).toContain("src/auth.js");
      expect(noPostConfirms).toHaveLength(0);

      // With post=true but user declines confirmation: still never calls `gh api`
      const { ctx: declineCtx, confirms: declineConfirms } = makeCtx(repo, false);
      const declined = await prTool?.execute(
        "pr-2",
        { ref: "42", post: true },
        undefined,
        undefined,
        declineCtx,
      );
      expect(declined?.isError).toBe(false);
      expect(declineConfirms).toHaveLength(1);

      const apiCalls = (await readFakeGhArgvLog(ghLog)).filter((entry) => entry.argv[0] === "api");
      expect(apiCalls).toHaveLength(0);
    } finally {
      restoreGh();
      restoreOcr();
    }
  });

  it("retries once with body-only review when GitHub returns 422 on inline comments", async () => {
    const base = await makeTempDir("ocr-e2e-pr-422-");
    const repo = await initPrRepo(base);
    const ghLog = join(base, "gh.log");
    const stateDir = join(base, "gh-state");
    const restoreOcr = useFakeOcr("auto");
    const restoreGh = useFakeGh({ argvLog: ghLog, postMode: "422-then-ok", stateDir });

    try {
      const tools = registerTools();
      const prTool = tools.get("ocr_pr");
      const { ctx, confirms } = makeCtx(repo, true);

      const out = await prTool?.execute(
        "pr-422",
        { ref: "42", post: true },
        undefined,
        undefined,
        ctx,
      );
      expect(out?.isError).toBe(false);
      expect(confirms).toHaveLength(1);
      expect(out?.content[0]?.text).toContain("review body");

      const apiCalls = (await readFakeGhArgvLog(ghLog)).filter((entry) => entry.argv[0] === "api");
      expect(apiCalls).toHaveLength(2);
      const firstComments = apiCalls[0]?.payload?.["comments"] as unknown[] | undefined;
      expect(Array.isArray(firstComments) && firstComments.length > 0).toBe(true);
      expect(apiCalls[1]?.payload?.["comments"]).toEqual([]);
    } finally {
      restoreGh();
      restoreOcr();
    }
  });

  it("does not retry on network error and redacts secrets from gh stderr", async () => {
    const base = await makeTempDir("ocr-e2e-pr-neterr-");
    const repo = await initPrRepo(base);
    const ghLog = join(base, "gh.log");
    const stateDir = join(base, "gh-state");
    const restoreOcr = useFakeOcr("auto");
    const restoreGh = useFakeGh({ argvLog: ghLog, postMode: "network-error", stateDir });

    try {
      const tools = registerTools();
      const prTool = tools.get("ocr_pr");
      const { ctx } = makeCtx(repo, true);

      const out = await prTool?.execute(
        "pr-net",
        { ref: "42", post: true },
        undefined,
        undefined,
        ctx,
      );
      const text = out?.content[0]?.text ?? "";
      expect(text).toContain("lookup api.github.com failed");
      expect(text).not.toContain("ghp_superSecretToken123456");

      const apiCalls = (await readFakeGhArgvLog(ghLog)).filter((entry) => entry.argv[0] === "api");
      expect(apiCalls).toHaveLength(1);
    } finally {
      restoreGh();
      restoreOcr();
    }
  });
});
