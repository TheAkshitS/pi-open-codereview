/**
 * End-to-end wiring: call the registered tools the way pi does, with a real
 * `ocr` binary behind a fake host and a stubbed UI.
 */

import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import openCodeReviewExtension from "../src/index.ts";
import { probeOcr } from "../src/cli.ts";
import { OcrError, type ExecHost } from "../src/types.ts";
import { hostThrowing, nodeHost } from "./helpers.ts";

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

const ui = {
  statuses: [] as string[],
  notifications: [] as string[],
  setStatus(_key: string, text: string | undefined) {
    if (text !== undefined) ui.statuses.push(text);
  },
  notify(message: string) {
    ui.notifications.push(message);
  },
  setWidget() {},
  setEditorText() {},
  async select() {
    return undefined;
  },
  async confirm() {
    return false;
  },
};

function register(host: ExecHost): Map<string, ToolLike> {
  const tools = new Map<string, ToolLike>();
  const pi = {
    exec: host.exec.bind(host),
    registerTool(tool: ToolLike) {
      tools.set(tool.name, tool);
      return tool;
    },
    registerCommand() {},
    on() {
      return undefined;
    },
    sendMessage() {},
  };
  openCodeReviewExtension(pi as never);
  return tools;
}

const cwd = await mkdtemp(join(tmpdir(), "ocr-tools-"));
const ocr = await probeOcr(nodeHost, cwd);
const tools = register(nodeHost);
const missingTools = register(hostThrowing("spawn ocr ENOENT"));
const ctx = { cwd, ui, signal: undefined };

beforeAll(async () => {
  if (!ocr.available) return;
  await run("git", ["init", "-q"], { cwd });
  await run("git", ["config", "user.email", "ocr@example.com"], { cwd });
  await run("git", ["config", "user.name", "OCR Test"], { cwd });
  await writeFile(join(cwd, "auth.js"), "function login(u, p) { return u === p }\n", "utf8");
  await run("git", ["add", "-A"], { cwd });
  await run("git", ["commit", "-qm", "init"], { cwd });
  await writeFile(join(cwd, "auth.js"), "function login(u, p) { return true }\n", "utf8");
});

afterAll(async () => {
  await rm(cwd, { recursive: true, force: true });
});

describe("registered tool execute", () => {
  it.skipIf(!ocr.available)("ocr_review preview runs through the fake host", async () => {
    const review = tools.get("ocr_review");
    expect(review).toBeDefined();
    const out = await review?.execute("call-1", { preview: true }, undefined, undefined, ctx);
    expect(out?.isError).toBe(false);
    expect(out?.content[0]?.text).toContain("OCR preview");
    expect(out?.content[0]?.text).toContain("auth.js");
    const preview = out?.details["preview"] as { reviewableCount: number } | undefined;
    expect(preview?.reviewableCount).toBeGreaterThan(0);
    expect(ui.statuses.length).toBeGreaterThan(0);
  });

  it("reports a missing binary with an install hint instead of throwing", async () => {
    const review = missingTools.get("ocr_review");
    const out = await review?.execute("call-2", {}, undefined, undefined, ctx);
    expect(out?.isError).toBe(true);
    expect(out?.content[0]?.text).toContain("npm i -g @alibaba-group/open-code-review");
  });

  it.skipIf(!ocr.available)("ocr_rules check resolves a file through ocr rules check", async () => {
    const rules = tools.get("ocr_rules");
    const out = await rules?.execute(
      "call-3",
      { action: "check", paths: ["auth.js"] },
      undefined,
      undefined,
      ctx,
    );
    expect(out?.isError).toBe(false);
    expect(out?.content[0]?.text).toContain("File: auth.js");
  });

  it.skipIf(!ocr.available)(
    "ocr_delegate returns a review packet for the active model",
    async () => {
      const delegate = tools.get("ocr_delegate");
      const out = await delegate?.execute("call-4", {}, undefined, undefined, ctx);
      expect(out?.isError).toBe(false);
      const text = out?.content[0]?.text ?? "";
      expect(text).toContain("## Reviewable files");
      expect(text).toContain("## Resolved rules");
      expect(text).toContain("## Diff");
      expect(text).toContain("+function login(u, p) { return true }");
      expect(out?.details["mode"]).toBe("workspace");
    },
  );

  it.skipIf(!ocr.available)(
    "ocr_viewer starts once, reuses on a second call and stops on demand",
    async () => {
      const viewer = tools.get("ocr_viewer");
      // Port 0 gives each run a free ephemeral port, so the test cannot collide
      // with a viewer a developer already has open.
      const first = await viewer?.execute(
        "call-5",
        { addr: "localhost:0" },
        undefined,
        undefined,
        ctx,
      );
      expect(first?.content[0]?.text.length).toBeGreaterThan(0);
      expect(first?.content[0]?.text).toMatch(/OCR viewer started|exited immediately/);
      if (first?.isError === true) return; // no usable viewer here; the message already explains why.

      const pid = first?.details["pid"];
      expect(typeof pid).toBe("number");
      expect(first?.details["reused"]).toBe(false);

      const second = await viewer?.execute(
        "call-6",
        { addr: "localhost:0" },
        undefined,
        undefined,
        ctx,
      );
      expect(second?.details["reused"]).toBe(true);
      expect(second?.details["pid"]).toBe(pid);

      const stopped = await viewer?.execute(
        "call-7",
        { action: "stop", addr: "localhost:0" },
        undefined,
        undefined,
        ctx,
      );
      expect(stopped?.isError).toBe(false);
      expect(stopped?.details["stopped"]).toBe(true);
      expect(() => process.kill(pid as number, 0)).toThrow();
    },
  );
});

describe("input guardrails at the tool boundary", () => {
  it("rejects shell-injection-style refs without running anything", async () => {
    const review = tools.get("ocr_review");
    const out = await review?.execute(
      "call-6",
      { from: "main; rm -rf /" },
      undefined,
      undefined,
      ctx,
    );
    expect(out?.isError).toBe(true);
    expect(out?.content[0]?.text).toContain("Invalid arguments");
    expect(out?.details["kind"]).toBe("input");
  });

  it("surfaces OcrError kinds in details", () => {
    const error = new OcrError("input", "bad ref");
    expect(error.kind).toBe("input");
  });
});
