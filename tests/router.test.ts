import { describe, expect, it } from "vite-plus/test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import openCodeReviewExtension from "../src/index.ts";

function setup() {
  const commands = new Map<string, (args: string, ctx: unknown) => Promise<void>>();
  const messages: { content: string; details?: Record<string, unknown> }[] = [];
  const pi = {
    registerTool() {
      return undefined;
    },
    registerCommand(
      name: string,
      spec: { handler: (args: string, ctx: unknown) => Promise<void> },
    ) {
      commands.set(name, spec.handler);
      return undefined;
    },
    on() {
      return undefined;
    },
    sendMessage(message: { content: string; details?: Record<string, unknown> }) {
      messages.push(message);
      return undefined;
    },
    async exec() {
      throw new Error("no process expected for an invalid router input");
    },
  } as unknown as ExtensionAPI;
  openCodeReviewExtension(pi);
  return { commands, messages };
}

const ctx = {
  cwd: process.cwd(),
  ui: { setStatus() {}, notify() {}, confirm: async () => true, select: async () => undefined },
};

describe("/ocr router parsing", () => {
  it("reports an unterminated quote instead of treating it as text", async () => {
    const { commands, messages } = setup();
    const handler = commands.get("ocr");
    expect(handler).toBeDefined();
    await handler?.('review "unterminated', ctx);
    expect(messages[0]?.content).toContain("Invalid arguments");
    expect(messages[0]?.content).toMatch(/quote/iu);
  });

  it("prints usage for an empty command without probing a binary", async () => {
    const { commands, messages } = setup();
    await commands.get("ocr")?.("", ctx);
    expect(messages[0]?.content).toContain("/ocr-review");
  });
});
