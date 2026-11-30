import { describe, expect, it } from "vite-plus/test";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import openCodeReviewExtension from "../src/index.ts";
import type { ExecHost } from "../src/types.ts";
import { fixturePath } from "./helpers.ts";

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

/** Fake host: versions answer probes, review writes the 1.14 fixture to --output. */
function host(): ExecHost {
  return {
    async exec(command, args) {
      if (args[0] === "--version") {
        return {
          stdout: command === "git" ? "git version 2.54.0\n" : "open-code-review 1.14.4\n",
          stderr: "",
          code: 0,
        };
      }
      const index = args.indexOf("--output");
      if (index >= 0 && args[index + 1] !== undefined) {
        await writeFile(
          args[index + 1] as string,
          await readFile(fixturePath("review-1.14.json")),
          "utf8",
        );
      }
      return { stdout: "", stderr: "", code: 0 };
    },
  };
}

function setup() {
  const tools = new Map<string, ToolLike>();
  const fakeHost = host();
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
    exec: fakeHost.exec.bind(fakeHost),
    stream: fakeHost.stream,
  } as unknown as ExtensionAPI;
  openCodeReviewExtension(pi);
  return tools;
}

describe("tool fix consent", () => {
  it("plans instead of writing when apply is omitted", async () => {
    const tools = setup();
    const cwd = await mkdtemp(join(tmpdir(), "ocr-consent-"));
    let confirmed = 0;
    const ctx = {
      cwd,
      ui: { setStatus() {}, notify() {}, confirm: async () => ((confirmed += 1), true) },
    };
    const result = await tools
      .get("ocr_fix")
      ?.execute("call", { confidence: "all" }, undefined, undefined, ctx);
    expect(result?.details.dryRun).toBe(true);
    expect(confirmed).toBe(0);
  });

  it("asks before writing when apply is true", async () => {
    const tools = setup();
    const cwd = await mkdtemp(join(tmpdir(), "ocr-consent-"));
    let confirmed = 0;
    const ctx = {
      cwd,
      ui: { setStatus() {}, notify() {}, confirm: async () => ((confirmed += 1), true) },
    };
    const result = await tools
      .get("ocr_fix")
      ?.execute("call", { confidence: "all", apply: true }, undefined, undefined, ctx);
    expect(confirmed).toBe(1);
    expect(result?.details.dryRun).toBe(false);
  });

  it("does not write when the confirmation is declined", async () => {
    const tools = setup();
    const cwd = await mkdtemp(join(tmpdir(), "ocr-consent-"));
    const ctx = {
      cwd,
      ui: { setStatus() {}, notify() {}, confirm: async () => false },
    };
    const result = await tools
      .get("ocr_fix")
      ?.execute("call", { confidence: "all", apply: true }, undefined, undefined, ctx);
    expect(result?.content[0]?.text).toContain("no files were written");
  });

  it("refuses the loop without apply and never reviews", async () => {
    const tools = setup();
    const cwd = await mkdtemp(join(tmpdir(), "ocr-consent-"));
    let confirmed = 0;
    const ctx = {
      cwd,
      ui: { setStatus() {}, notify() {}, confirm: async () => ((confirmed += 1), true) },
    };
    const result = await tools.get("ocr_loop")?.execute("call", {}, undefined, undefined, ctx);
    expect(result?.isError).toBe(true);
    expect(result?.content[0]?.text).toContain("apply: true");
    expect(confirmed).toBe(0);
  });
});
