import { describe, expect, it } from "vite-plus/test";

import { spawnCollect } from "../src/spawn.ts";

const node = (script: string, options: Parameters<typeof spawnCollect>[2] = {}) =>
  spawnCollect(process.execPath, ["-e", script], options);

describe("spawnCollect", () => {
  it("delivers CRLF stderr lines without the trailing carriage return", async () => {
    const lines: string[] = [];
    const result = await node("process.stderr.write('one\\r\\ntwo\\r\\n')", {
      onStderrLine: (line) => lines.push(line),
    });

    expect(lines).toEqual(["one", "two"]);
    expect(result.stderr).toBe("one\r\ntwo\r\n");
  });

  it("caps each stream independently", async () => {
    const lines: string[] = [];
    const result = await node(
      "process.stderr.write('a\\nb\\nc\\n', () => setTimeout(() => process.stdout.write('x'.repeat(4096)), 50))",
      { maxBuffer: 64, onStderrLine: (line) => lines.push(line) },
    );

    expect(result.truncated).toBe(true);
    expect(result.stdout).toHaveLength(64);
    // The stdout cap must not drop stderr.
    expect(lines).toEqual(["a", "b", "c"]);
    expect(result.stderr).toBe("a\nb\nc\n");
  });

  it("counts maxBuffer in bytes, not UTF-16 code units", async () => {
    const result = await node("process.stdout.write('áéí')", { maxBuffer: 4 });

    expect(result.truncated).toBe(true);
    expect(Buffer.byteLength(result.stdout, "utf8")).toBeLessThanOrEqual(4);
  });

  it("survives a throwing stderr line renderer", async () => {
    const result = await node("process.stderr.write('one\\ntwo\\n')", {
      onStderrLine: () => {
        throw new Error("renderer exploded");
      },
    });

    expect(result.code).toBe(0);
    expect(result.stderr).toBe("one\ntwo\n");
  });

  it("settles when a grandchild keeps the inherited pipes open", async () => {
    const started = Date.now();
    // The direct child exits at once; the grandchild inherits the pipes and
    // outlives it, so `close` only fires once the drain grace destroys them.
    const result = await node(
      "const g = require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 8000)'], { stdio: ['ignore', 'inherit', 'inherit'] }); g.unref();",
    );

    expect(result.code).toBe(0);
    expect(Date.now() - started).toBeLessThan(6000);
  }, 20_000);
});
