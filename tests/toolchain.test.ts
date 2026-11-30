import { describe, expect, it } from "vite-plus/test";
import openCodeReviewExtension, { toolPrecheck } from "../src/index.ts";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

interface ToolReturnLike {
  content: { type: "text"; text: string }[];
  details: Record<string, unknown>;
  isError: boolean;
}

interface ToolLike {
  name: string;
  execute: (
    toolCallId: string,
    params: Record<string, unknown>,
    signal: AbortSignal | undefined,
    onUpdate: ((update: unknown) => void) | undefined,
    ctx: unknown,
  ) => Promise<ToolReturnLike>;
}

/** Fake pi host: answers `ocr --version` / `git --version` without real binaries. */
function setupToolchain(ocr: string | null, git: string | null) {
  const tools = new Map<string, ToolLike>();
  const pi = {
    registerTool(tool: ToolLike) {
      tools.set(tool.name, tool);
      return tool;
    },
    registerCommand() {
      return undefined;
    },
    on() {
      return undefined;
    },
    sendMessage() {
      return undefined;
    },
    async exec(command: string) {
      if (command === "git") {
        if (git === null) throw new Error("spawn git ENOENT");
        return { stdout: git, stderr: "", code: 0, killed: false };
      }
      if (ocr === null) throw new Error("spawn ocr ENOENT");
      return { stdout: ocr, stderr: "", code: 0, killed: false };
    },
  } as unknown as ExtensionAPI;
  openCodeReviewExtension(pi);
  return { pi, tools };
}

const toolCtx = {
  cwd: process.cwd(),
  ui: { setStatus() {}, notify() {}, confirm: async () => true },
};

async function runTool(name: string, ocr: string | null, git: string | null) {
  const { tools } = setupToolchain(ocr, git);
  const tool = tools.get(name);
  if (tool === undefined) throw new Error(`tool ${name} is not registered`);
  return tool.execute("call-1", {}, undefined, undefined, toolCtx);
}

describe("tool toolchain precheck", () => {
  it("rejects an ocr version outside 1.14–1.x", async () => {
    const res = await runTool("ocr_review", "ocr 1.13.0", "git version 2.45.0");
    expect(res.isError).toBe(true);
    expect(res.content[0]?.text).toContain("1.13.0");
    expect(res.content[0]?.text).toContain("outside the supported range");
    // A version mismatch is an upgrade, not a fresh install.
    expect(res.content[0]?.text).not.toContain("npm i -g");
  });

  it("rejects git 2.40 for a git-needing tool with a 2.41 message", async () => {
    const res = await runTool("ocr_review", "ocr 1.14.0", "git version 2.40.1");
    expect(res.isError).toBe(true);
    expect(res.content[0]?.text).toContain("2.41");
    expect(res.content[0]?.text).toMatch(/upgrade/i);
    expect(res.content[0]?.text).not.toContain("npm i -g");
  });

  it("keeps the install hint when ocr is missing", async () => {
    const res = await runTool("ocr_review", null, "git version 2.45.0");
    expect(res.isError).toBe(true);
    expect(res.content[0]?.text).toContain("npm i -g");
  });

  it("passes a supported ocr + git pair", async () => {
    const { pi } = setupToolchain("ocr 1.15.0", "git version 2.42.0");
    await expect(toolPrecheck(pi, process.cwd(), true)).resolves.toBeUndefined();
  });

  it("does not probe git for tools that do not need history", async () => {
    const { pi } = setupToolchain("ocr 1.15.0", "git version 2.40.1");
    await expect(toolPrecheck(pi, process.cwd(), false)).resolves.toBeUndefined();
  });
});
