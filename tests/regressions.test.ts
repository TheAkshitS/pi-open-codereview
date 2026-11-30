import { describe, expect, it } from "vite-plus/test";
import { mkdtemp, readFile, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { FIX_FLAGS, LOOP_FLAGS, parseFlags } from "../src/args.ts";
import { applyFixes, locateBlock, runLoopMode, viewPr } from "../src/modes.ts";
import type { ExecHost, Finding } from "../src/types.ts";

function finding(overrides: Partial<Finding>): Finding {
  return {
    path: "src/a.ts",
    content: "Use strict equality",
    severity: "high",
    startLine: 2,
    endLine: 2,
    existingCode: "if (a == b) {",
    suggestionCode: "if (a === b) {",
    ...overrides,
  };
}

async function workspace(): Promise<string> {
  return await mkdtemp(join(tmpdir(), "pi-ocr-regress-"));
}

describe("loop flags", () => {
  it("refuses --dry-run instead of accepting it and writing anyway", () => {
    const parsed = parseFlags(["--dry-run"], LOOP_FLAGS);
    expect(parsed.errors.length).toBeGreaterThan(0);
    expect(parsed.flags.dryRun).toBeUndefined();
  });

  it("keeps --dry-run on fix", () => {
    expect(parseFlags(["--dry-run"], FIX_FLAGS).flags.dryRun).toBe(true);
  });
});

describe("loop scope", () => {
  const unusedHost: ExecHost = {
    async exec() {
      throw new Error("no process expected: the loop must refuse before reviewing");
    },
  };

  it("refuses --from/--to/--commit instead of burning rounds on a fixed range", async () => {
    for (const review of [{ from: "main" }, { to: "HEAD" }, { commit: "HEAD~1" }]) {
      await expect(
        runLoopMode({ host: unusedHost, cwd: "/tmp" }, { mode: "review", review, scan: {} }),
      ).rejects.toThrow(/--commit, --from and --to cannot be used/u);
    }
  });
});

describe("locateBlock ambiguity", () => {
  it("refuses to pick between two matches inside the reported window", () => {
    const content = 'throw new Error("x");\nsomethingElse();\nthrow new Error("x");\n';
    expect(locateBlock(content, 'throw new Error("x");', 2)).toBeUndefined();
  });

  it("uses the only match inside the window", () => {
    const content = 'a();\nthrow new Error("x");\nb();\nc();\nd();\nthrow new Error("x");\n';
    expect(locateBlock(content, 'throw new Error("x");', 2)?.index).toBe(5);
  });
});

describe("applyFixes line endings", () => {
  it("writes the replacement with the file's own CRLF endings", async () => {
    const cwd = await workspace();
    const file = join(cwd, "a.ts");
    await writeFile(file, "if (a == b) {\r\n  x();\r\n}\r\n", "utf8");

    const report = await applyFixes({ cwd }, [
      finding({
        path: "a.ts",
        existingCode: "if (a == b) {",
        suggestionCode: "if (a === b) {\n  // strict",
      }),
    ]);

    expect(report.applied).toHaveLength(1);
    expect(await readFile(file, "utf8")).toBe("if (a === b) {\r\n  // strict\r\n  x();\r\n}\r\n");
  });
});

describe("applyFixes symlinks", () => {
  it("refuses to write through a symlink and reports why", async () => {
    const cwd = await workspace();
    const target = join(cwd, "target.ts");
    await writeFile(target, "if (a == b) {\n", "utf8");
    await symlink(target, join(cwd, "link.ts"));

    const report = await applyFixes({ cwd }, [finding({ path: "link.ts" })]);

    expect(report.applied).toHaveLength(0);
    expect(report.skipped[0]?.reason).toContain("symbolic link");
    expect(await readFile(target, "utf8")).toBe("if (a == b) {\n");
  });
});

describe("pull-request refs", () => {
  const unusedHost: ExecHost = {
    async exec(command, args) {
      throw new Error(`no process expected, got ${command} ${args.join(" ")}`);
    },
  };

  it("rejects an option-like ref before any gh/glab invocation", async () => {
    await expect(viewPr(unusedHost, ".", "-Rattacker/repo")).rejects.toThrow(/Invalid ref/u);
    await expect(viewPr(unusedHost, ".", "--web")).rejects.toThrow(/Invalid ref/u);
  });

  it("refuses a ref naming a repository this checkout does not track", async () => {
    const host: ExecHost = {
      async exec(command, args) {
        if (command === "git" && args[0] === "remote") {
          return {
            stdout: "origin\tgit@github.com:mine/repo.git (fetch)\n",
            stderr: "",
            code: 0,
            killed: false,
          };
        }
        throw new Error(`unexpected ${command} ${args.join(" ")}`);
      },
    };
    await expect(viewPr(host, ".", "https://github.com/other/repo/pull/7")).rejects.toThrow(
      /tracks mine\/repo/u,
    );
  });
});
