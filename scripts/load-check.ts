/**
 * Fast load smoke test: import the extension with a fake pi object and print
 * the registered tools/commands. No pi session, no network, no LLM.
 *
 * `bun run scripts/load-check.ts`
 */

import openCodeReviewExtension from "../src/index.ts";

interface ToolLike {
  name: string;
  label: string;
  description: string;
  parameters: { type?: string; properties?: Record<string, unknown>; required?: string[] };
}

const tools: ToolLike[] = [];
const commands: string[] = [];

const fakePi = {
  registerTool(tool: ToolLike) {
    tools.push(tool);
    return tool;
  },
  registerCommand(name: string) {
    commands.push(name);
  },
  sendMessage() {
    /* not exercised at load time */
  },
  async exec() {
    return { stdout: "", stderr: "", code: 0 };
  },
};

openCodeReviewExtension(fakePi as never);

const problems: string[] = [];
if (tools.length !== 9) problems.push(`expected 9 tools, got ${tools.length}`);
if (commands.length !== 10) problems.push(`expected 10 commands, got ${commands.length}`);
for (const tool of tools) {
  if (tool.parameters.type !== "object") problems.push(`${tool.name}: parameters is not an object schema`);
  if (Object.keys(tool.parameters.properties ?? {}).length === 0) {
    problems.push(`${tool.name}: no parameter properties`);
  }
}

console.log(`tools (${tools.length}):`);
for (const tool of tools) {
  const keys = Object.keys(tool.parameters.properties ?? {}).join(", ");
  console.log(`  ${tool.name.padEnd(14)} [${keys}]`);
}
console.log(`commands (${commands.length}): ${commands.join(", ")}`);

if (problems.length > 0) {
  console.error(`\nload check FAILED:\n- ${problems.join("\n- ")}`);
  process.exit(1);
}
console.log("\nload check OK");
