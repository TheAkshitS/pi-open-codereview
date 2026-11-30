/**
 * Streaming progress, AbortSignal cancellation, and `--output` safety E2E.
 *
 * Exercises `src/index.ts` → `src/actions.ts` → `src/modes.ts` → `src/cli.ts`
 * → `src/spawn.ts` → `src/progress.ts` against `tests/fake-ocr.js`.
 */

import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import openCodeReviewExtension from "../src/index.ts";
import { nodeHost, readFakeOcrArgvLog, useFakeOcr } from "./helpers.ts";

const run = promisify(execFile);

interface ToolLike {
  name: string;
  execute: (
    id: string,
    params: Record<string, unknown>,
    signal: AbortSignal | undefined,
    onUpdate: ((update: { content: { type: string; text: string }[] }) => void) | undefined,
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

describe("streaming progress and cancellation E2E", () => {
  let cwd = "";
  let argvDir = "";
  let argvLog = "";

  beforeAll(async () => {
    cwd = await mkdtemp(join(tmpdir(), "ocr-e2e-stream-"));
    argvDir = await mkdtemp(join(tmpdir(), "ocr-e2e-stream-argv-"));
    argvLog = join(argvDir, "argv.log");

    await run("git", ["init", "-q"], { cwd });
    await run("git", ["config", "user.email", "ocr@example.com"], { cwd });
    await run("git", ["config", "user.name", "OCR Test"], { cwd });
    await writeFile(join(cwd, "auth.js"), "export const ok = true;\n", "utf8");
    await run("git", ["add", "-A"], { cwd });
    await run("git", ["commit", "-qm", "init"], { cwd });
    await writeFile(join(cwd, "auth.js"), "export const ok = false;\n", "utf8");
  });

  afterAll(async () => {
    await rm(cwd, { recursive: true, force: true });
    await rm(argvDir, { recursive: true, force: true });
  });

  it("streams ANSI-stripped progress via /ocr-review with --audience human and stays silent with --progress off", async () => {
    const restore = useFakeOcr("auto", argvLog, { streamProgress: true });
    try {
      const commands = new Map<string, (args: string, ctx: unknown) => Promise<void>>();
      const messages: { content: string }[] = [];
      const pi = {
        exec: nodeHost.exec.bind(nodeHost),
        registerTool() {},
        registerCommand(
          name: string,
          spec: { handler: (args: string, ctx: unknown) => Promise<void> },
        ) {
          commands.set(name, spec.handler);
        },
        on() {
          return undefined;
        },
        sendMessage(message: { content: string }) {
          messages.push(message);
        },
      } as unknown as ExtensionAPI;
      openCodeReviewExtension(pi);

      const statuses: (string | undefined)[] = [];
      const ctx = {
        cwd,
        ui: {
          setStatus(_key: string, text: string | undefined) {
            statuses.push(text);
          },
          notify() {},
          setWidget() {},
          setEditorText() {},
          async select() {
            return undefined;
          },
          async confirm() {
            return false;
          },
        },
      };

      await commands.get("ocr-review")?.("", ctx);
      expect(messages.at(-1)?.content).toContain("src/auth.js");
      expect(statuses.at(-1)).toBeUndefined();

      const nonEmptyStatuses = statuses.filter((s): s is string => s !== undefined);
      expect(nonEmptyStatuses.length).toBeGreaterThan(0);
      for (const line of nonEmptyStatuses) {
        // oxlint-disable-next-line no-control-regex
        expect(line).not.toMatch(/\x1b\[/u);
        expect(line.length).toBeLessThanOrEqual(72);
      }

      const logged = await readFakeOcrArgvLog(argvLog);
      const humanCall = logged.filter((entry) => entry.argv[0] === "review").at(-1);
      const humanAudienceIdx = humanCall?.argv.indexOf("--audience") ?? -1;
      expect(humanCall?.argv[humanAudienceIdx + 1]).toBe("human");

      await commands.get("ocr-review")?.("--progress off", ctx);
      const afterOff = await readFakeOcrArgvLog(argvLog);
      const agentCall = afterOff.filter((entry) => entry.argv[0] === "review").at(-1);
      const agentAudienceIdx = agentCall?.argv.indexOf("--audience") ?? -1;
      expect(agentCall?.argv[agentAudienceIdx + 1]).toBe("agent");
    } finally {
      restore();
    }
  });

  it("cancels a running review promptly on AbortSignal and reports kind=cancelled", async () => {
    const restore = useFakeOcr("auto", undefined, { streamProgress: true, holdMs: 5_000 });
    try {
      const tools = registerTools();
      const review = tools.get("ocr_review");
      const statuses: (string | undefined)[] = [];
      const controller = new AbortController();

      const ctx = {
        cwd,
        ui: {
          setStatus(_key: string, text: string | undefined) {
            statuses.push(text);
          },
          notify() {},
          setWidget() {},
          setEditorText() {},
          async select() {
            return undefined;
          },
          async confirm() {
            return false;
          },
        },
      };

      const startedAt = Date.now();
      const timer = setTimeout(() => controller.abort(), 150);
      try {
        const out = await review?.execute("stream-abort", {}, controller.signal, undefined, ctx);
        const elapsed = Date.now() - startedAt;

        expect(out?.isError).toBe(true);
        expect(out?.details["kind"]).toBe("cancelled");
        expect(elapsed).toBeLessThan(3_000);
        expect(statuses.at(-1)).toBeUndefined();
      } finally {
        clearTimeout(timer);
      }
    } finally {
      restore();
    }
  });

  it("does not read or delete a pre-existing --output file when ocr fails", async () => {
    const restore = useFakeOcr("fail");
    try {
      const sentinelPath = join(cwd, "kept-output.json");
      const sentinelContent = JSON.stringify({ sentinel: "must-stay-intact" });
      await writeFile(sentinelPath, sentinelContent, "utf8");

      const tools = registerTools();
      const review = tools.get("ocr_review");
      const ctx = {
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
            return false;
          },
        },
      };

      const out = await review?.execute(
        "stream-fail-output",
        { output: sentinelPath },
        undefined,
        undefined,
        ctx,
      );

      expect(out?.isError).toBe(true);
      expect(await readFile(sentinelPath, "utf8")).toBe(sentinelContent);
    } finally {
      restore();
    }
  });
});
