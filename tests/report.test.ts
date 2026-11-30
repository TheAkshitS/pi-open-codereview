import { describe, expect, it } from "vite-plus/test";
import { toMarkdown, toSarif } from "../src/report.ts";
import type { Finding } from "../src/types.ts";

function finding(overrides: Partial<Finding> = {}): Finding {
  return {
    path: "src/a.ts",
    content: "Use strict equality",
    severity: "high",
    startLine: 3,
    endLine: 3,
    category: "bug",
    ...overrides,
  };
}

describe("toSarif", () => {
  it("emits a valid 2.1.0 log with severity levels and regions", () => {
    const sarif = toSarif(
      [
        finding({ severity: "critical", startLine: 2, endLine: 4 }),
        finding({ severity: "medium", path: "src\\b.ts", startLine: 9, endLine: 9 }),
        finding({ severity: "low", startLine: 1, endLine: 0, category: undefined }),
      ],
      { tool: "ocr", version: "1.14.4" },
    );
    expect(sarif.version).toBe("2.1.0");
    expect(sarif.$schema).toContain("sarif-2.1.0");
    const run = sarif.runs[0];
    expect(run?.tool.driver.name).toBe("ocr");
    expect(run?.tool.driver.version).toBe("1.14.4");
    expect(run?.results.map((r) => r.level)).toEqual(
      expect.arrayContaining(["error", "warning", "note"]),
    );
    const first = run?.results[0];
    expect(first?.locations[0]?.physicalLocation.artifactLocation.uri).toBe("src/a.ts");
    expect(first?.locations[0]?.physicalLocation.region).toEqual({ startLine: 2, endLine: 4 });
    const windowsPath = run?.results.find(
      (r) => r.locations[0]?.physicalLocation.artifactLocation.uri === "src/b.ts",
    );
    expect(windowsPath).toBeDefined();
  });

  it("deduplicates rules by category and keeps ruleIndex in range", () => {
    const sarif = toSarif([
      finding({ category: "bug" }),
      finding({ category: "bug", path: "src/b.ts" }),
      finding({ category: "style", path: "src/c.ts" }),
    ]);
    const run = sarif.runs[0];
    expect(run?.tool.driver.rules).toHaveLength(2);
    for (const result of run?.results ?? []) {
      expect(run?.tool.driver.rules[result.ruleIndex]?.id).toBe(result.ruleId);
    }
  });

  it("clamps an unknown line to 1 instead of emitting line 0", () => {
    const sarif = toSarif([finding({ startLine: 0, endLine: 0 })]);
    expect(sarif.runs[0]?.results[0]?.locations[0]?.physicalLocation.region).toEqual({
      startLine: 1,
      endLine: 1,
    });
  });
});

describe("toMarkdown", () => {
  it("renders severity, location, content and suggestion", () => {
    const md = toMarkdown([finding({ suggestionCode: "if (a === b) {" })], {
      title: "Review of main",
      scope: "main...HEAD",
      confidence: "high",
    });
    expect(md.startsWith("# Review of main")).toBe(true);
    expect(md).toContain("scope: main...HEAD");
    expect(md).toContain("**HIGH** (bug) `src/a.ts:3`");
    expect(md).toContain("Use strict equality");
    expect(md).toContain("```suggestion\nif (a === b) {\n```");
  });

  it("says so when nothing matched, instead of an empty file", () => {
    const md = toMarkdown([]);
    expect(md).toContain("No findings matched");
  });
});
