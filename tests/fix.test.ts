import { describe, expect, it } from "vite-plus/test";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyFixes, locateBlock } from "../src/modes.ts";
import type { Finding } from "../src/types.ts";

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

describe("locateBlock", () => {
  it("finds a unique exact block", () => {
    const content = "line1\nif (a == b) {\nline3\n";
    const located = locateBlock(content, "if (a == b) {", 2);
    expect(located?.index).toBe(content.indexOf("if (a == b) {"));
  });

  it("handles CRLF files", () => {
    const content = "a\r\nif (x == y) {\r\nb\r\n";
    const located = locateBlock(content, "if (x == y) {\nb", 2);
    expect(located?.index).toBe(3);
  });

  it("picks the occurrence nearest the reported line when repeated", () => {
    const content = "dup();\n\n\ndup();\n";
    const located = locateBlock(content, "dup();", 4);
    expect(located?.index).toBe(content.lastIndexOf("dup();"));
  });

  it("refuses ambiguous matches far from the reported line", () => {
    const content = "dup();\n".repeat(10);
    expect(locateBlock(content, "dup();", 50)).toBeUndefined();
  });

  it("returns undefined when the block is absent", () => {
    expect(locateBlock("nothing here", "if (a == b) {", 1)).toBeUndefined();
  });
});

describe("applyFixes", () => {
  it("applies a high-confidence fix and rewrites the file", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "ocr-fix-"));
    await writeFile(
      join(cwd, "a.ts"),
      "export function f(a,b){\n  if (a == b) {\n    return 1;\n  }\n}\n",
    );
    const report = await applyFixes({ cwd }, [finding({ path: "a.ts" })]);
    expect(report.applied).toHaveLength(1);
    expect(report.files).toEqual(["a.ts"]);
    const after = await readFile(join(cwd, "a.ts"), "utf8");
    expect(after).toContain("a === b");
    expect(after).not.toContain("a == b");
  });

  it("skips low-confidence findings by default", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "ocr-fix-"));
    await writeFile(join(cwd, "a.ts"), "if (a == b) {\n");
    const report = await applyFixes({ cwd }, [finding({ severity: "low", path: "a.ts" })]);
    expect(report.applied).toHaveLength(0);
    expect(report.skipped[0]?.reason).toBeDefined();
    expect(await readFile(join(cwd, "a.ts"), "utf8")).toContain("a == b");
  });

  it("includes low confidence when asked", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "ocr-fix-"));
    await writeFile(join(cwd, "a.ts"), "if (a == b) {\n");
    const report = await applyFixes({ cwd }, [finding({ severity: "medium", path: "a.ts" })], {
      confidence: "all",
    });
    expect(report.applied).toHaveLength(1);
  });

  it("skips findings without a proposed replacement", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "ocr-fix-"));
    await writeFile(join(cwd, "a.ts"), "if (a == b) {\n");
    const report = await applyFixes({ cwd }, [finding({ suggestionCode: undefined })]);
    expect(report.applied).toHaveLength(0);
    expect(report.skipped[0]?.reason).toContain("no existing_code/suggestion_code");
  });

  it("skips a block that no longer matches", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "ocr-fix-"));
    await writeFile(join(cwd, "a.ts"), "already fixed\n");
    const report = await applyFixes({ cwd }, [finding({ path: "a.ts" })]);
    expect(report.applied).toHaveLength(0);
    expect(report.skipped[0]?.reason).toContain("not found");
  });

  it("refuses paths outside the workspace", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "ocr-fix-"));
    const report = await applyFixes({ cwd }, [
      finding({ path: "../../etc/passwd" }),
      finding({ path: "/etc/passwd" }),
    ]);
    expect(report.applied).toHaveLength(0);
    expect(report.skipped.every((s) => s.reason === "path escapes the workspace")).toBe(true);
  });

  it("does not write in dry-run mode", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "ocr-fix-"));
    await writeFile(join(cwd, "a.ts"), "if (a == b) {\n");
    const report = await applyFixes({ cwd }, [finding({ path: "a.ts" })], {
      dryRun: true,
    });
    expect(report.dryRun).toBe(true);
    expect(report.applied).toHaveLength(1);
    expect(await readFile(join(cwd, "a.ts"), "utf8")).toContain("a == b");
  });
});

describe("locateBlock with an empty block", () => {
  it("treats it as not locatable instead of looping forever", () => {
    expect(locateBlock("const a = 1;\n", "", 1)).toBeUndefined();
  });
});
