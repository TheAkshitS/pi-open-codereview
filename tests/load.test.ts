import { describe, expect, it } from "vite-plus/test";
import openCodeReviewExtension from "../src/index.ts";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

interface SchemaLike {
  type?: string;
  properties?: Record<string, unknown>;
  required?: string[];
}

interface RegisteredToolLike {
  name: string;
  label: string;
  description: string;
  parameters: SchemaLike;
}

const tools: RegisteredToolLike[] = [];
const commands: string[] = [];
const messages: unknown[] = [];

const fakePi = {
  registerTool(tool: RegisteredToolLike) {
    tools.push(tool);
    return tool;
  },
  registerCommand(name: string) {
    commands.push(name);
  },
  on() {
    return undefined;
  },
  sendMessage(message: unknown) {
    messages.push(message);
  },
  async exec() {
    return { stdout: "", stderr: "", code: 0 };
  },
} as unknown as ExtensionAPI;

openCodeReviewExtension(fakePi);

describe("extension load check", () => {
  it("registers all nine tools", () => {
    expect(tools.map((t) => t.name).sort()).toEqual(
      [
        "ocr_config",
        "ocr_delegate",
        "ocr_fix",
        "ocr_loop",
        "ocr_pr",
        "ocr_review",
        "ocr_rules",
        "ocr_scan",
        "ocr_viewer",
      ].sort(),
    );
  });

  it("registers the unified router and every slash command", () => {
    expect(commands.sort()).toEqual(
      [
        "ocr",
        "ocr-auth",
        "ocr-config",
        "ocr-fix",
        "ocr-loop",
        "ocr-pr",
        "ocr-review",
        "ocr-review-delegate",
        "ocr-rules",
        "ocr-scan",
        "ocr-sessions",
        "ocr-setup",
        "ocr-viewer",
      ].sort(),
    );
  });

  it("gives every tool a label, description and object schema", () => {
    for (const tool of tools) {
      expect(tool.label.length).toBeGreaterThan(0);
      expect(tool.description.length).toBeGreaterThan(20);
      expect(tool.parameters.type).toBe("object");
      expect(tool.parameters.properties).toBeDefined();
    }
  });

  it("exposes the documented review parameters", () => {
    const review = tools.find((t) => t.name === "ocr_review");
    expect(Object.keys(review?.parameters.properties ?? {}).sort()).toEqual(
      [
        "analysis",
        "background",
        "backgroundFile",
        "commit",
        "concurrency",
        "confidence",
        "effort",
        "exclude",
        "from",
        "interactive",
        "model",
        "output",
        "preview",
        "provider",
        "repo",
        "resume",
        "rule",
        "sarif",
        "saveMd",
        "timeout",
        "to",
      ].sort(),
    );
  });

  it("requires ref for ocr_pr and restricts enums", () => {
    const pr = tools.find((t) => t.name === "ocr_pr");
    expect(pr?.parameters.required).toContain("ref");
    const loop = tools.find((t) => t.name === "ocr_loop");
    const mode = (loop?.parameters.properties?.["mode"] ?? {}) as { anyOf?: { const?: string }[] };
    expect(mode.anyOf?.map((v) => v.const)).toEqual(["review", "scan"]);
  });

  it("marks fixed-value flags as enums, not free strings", () => {
    const scan = tools.find((t) => t.name === "ocr_scan");
    const confidence = (scan?.parameters.properties?.["confidence"] ?? {}) as {
      anyOf?: { const?: string }[];
    };
    expect(confidence.anyOf?.map((v) => v.const)).toEqual(["high", "all"]);
  });
});
