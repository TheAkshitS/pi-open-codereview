/**
 * Extension lifecycle E2E: verifies `session_shutdown` tears down tracked
 * viewer processes on `quit`, while preserving them on replacement flows
 * (`reload`, `new`, `resume`, `fork`) so the next session reuses them.
 */

import { createServer } from "node:net";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vite-plus/test";
import openCodeReviewExtension from "../src/index.ts";
import { stopViewer } from "../src/modes.ts";
import { nodeHost, useFakeOcr } from "./helpers.ts";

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

type ShutdownHandler = (event: { reason: string }) => Promise<void>;

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
  });
  return port;
}

function processAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

describe("session_shutdown viewer lifecycle E2E", () => {
  let restoreEnv: (() => void) | undefined;
  const startedAddrs: string[] = [];

  beforeAll(() => {
    restoreEnv = useFakeOcr("auto");
  });

  afterAll(() => {
    restoreEnv?.();
  });

  afterEach(async () => {
    for (const addr of startedAddrs.splice(0)) {
      await stopViewer({ addr }).catch(() => undefined);
    }
  });

  it("keeps tracked viewer alive on reload/new/resume/fork and terminates it on quit", async () => {
    const tools = new Map<string, ToolLike>();
    const shutdownHandlers: ShutdownHandler[] = [];

    const pi = {
      exec: nodeHost.exec.bind(nodeHost),
      registerTool(tool: ToolLike) {
        tools.set(tool.name, tool);
      },
      registerCommand() {},
      on(event: string, handler: ShutdownHandler) {
        if (event === "session_shutdown") shutdownHandlers.push(handler);
      },
      sendMessage() {},
    } as unknown as ExtensionAPI;

    openCodeReviewExtension(pi);
    expect(shutdownHandlers.length).toBeGreaterThan(0);

    const addr = `127.0.0.1:${String(await freePort())}`;
    startedAddrs.push(addr);

    const ctx = {
      cwd: process.cwd(),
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

    const viewer = tools.get("ocr_viewer");
    const started = await viewer?.execute("v1", { addr }, undefined, undefined, ctx);
    expect(started?.isError).toBe(false);
    const pid = started?.details["pid"] as number;
    expect(typeof pid).toBe("number");
    expect(processAlive(pid)).toBe(true);

    for (const reason of ["reload", "new", "resume", "fork"]) {
      await Promise.all(shutdownHandlers.map((fn) => fn({ reason })));
      expect(processAlive(pid)).toBe(true);
    }

    const reused = await viewer?.execute("v2", { addr }, undefined, undefined, ctx);
    expect(reused?.details["reused"]).toBe(true);
    expect(reused?.details["pid"]).toBe(pid);

    await Promise.all(shutdownHandlers.map((fn) => fn({ reason: "quit" })));
    expect(processAlive(pid)).toBe(false);
  });
});
