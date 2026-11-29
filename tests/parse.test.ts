import { describe, expect, it } from "vite-plus/test";
import {
  extractSessionId,
  filterFindings,
  normalizeFinding,
  parseJsonLoose,
  parsePreview,
  parseReview,
  sortFindings,
} from "../src/cli.ts";
import { OcrError } from "../src/types.ts";

/** Real payload shape from ocr v1.14.4 (internal/model/review.go + output.go). */
const reviewPayload = {
  schema_version: "1",
  review_status: "complete",
  status: "success",
  session_id: "8a2e2b5d-f1e0-479e-8ea6-b7f531107281",
  summary: {
    files_reviewed: 2,
    comments: 2,
    total_tokens: 1234,
    input_tokens: 1000,
    output_tokens: 234,
    elapsed: "12s",
  },
  comments: [
    {
      path: "src/auth.js",
      content: "Login always returns true; authentication is bypassed.",
      severity: "critical",
      category: "security",
      start_line: 2,
      end_line: 3,
      existing_code: "function login(u,p){ return true }",
      suggestion_code: "function login(u,p){ return u === p }",
      thinking: "The diff removes the comparison.",
    },
    {
      path: "math.js",
      content: "Subtraction replaced addition; likely a typo.",
      severity: "low",
      category: "bug",
      start_line: 2,
      end_line: 2,
    },
  ],
  warnings: [{ type: "agent", file: "math.js", message: "partial parse" }],
};

describe("parseReview", () => {
  it("normalises the verified v1.14 JSON schema", () => {
    const parsed = parseReview(reviewPayload);
    expect(parsed.status).toBe("success");
    expect(parsed.sessionId).toBe("8a2e2b5d-f1e0-479e-8ea6-b7f531107281");
    expect(parsed.findings).toHaveLength(2);
    expect(parsed.summary?.filesReviewed).toBe(2);
    expect(parsed.warnings[0]?.type).toBe("agent");
    const [critical] = parsed.findings;
    expect(critical?.severity).toBe("critical");
    expect(critical?.category).toBe("security");
    expect(critical?.startLine).toBe(2);
    expect(critical?.endLine).toBe(3);
    expect(critical?.suggestionCode).toContain("u === p");
    expect(critical?.existingCode).toContain("return true");
  });

  it("accepts camelCase and alias fields", () => {
    const finding = normalizeFinding({
      file_path: "a.ts",
      title: "Title",
      description: "Description",
      severity: "HIGH",
      startLine: 7,
      endLine: 8,
      suggestion: "const x = 1;",
      existingCode: "var x = 1;",
    });
    expect(finding).toBeDefined();
    expect(finding?.path).toBe("a.ts");
    expect(finding?.severity).toBe("high");
    expect(finding?.content).toBe("Description");
    expect(finding?.suggestionCode).toBe("const x = 1;");
  });

  it("drops entries without path or content and clamps endLine", () => {
    expect(normalizeFinding({ content: "no path" })).toBeUndefined();
    expect(normalizeFinding({ path: "x.ts" })).toBeUndefined();
    expect(
      normalizeFinding({ path: "x.ts", content: "c", start_line: 5, end_line: 1 })?.endLine,
    ).toBe(5);
  });

  it("never invents a severity", () => {
    expect(normalizeFinding({ path: "x", content: "c", severity: "urgent" })?.severity).toBe(
      "unknown",
    );
    expect(normalizeFinding({ path: "x", content: "c" })?.severity).toBe("unknown");
  });

  it("rejects non-object payloads", () => {
    expect(() => parseReview([])).toThrow(OcrError);
    expect(() => parseReview(null)).toThrow(OcrError);
  });
});

describe("parseJsonLoose", () => {
  it("parses JSON surrounded by progress logs", () => {
    const text = 'Reviewing…\n{"status":"success","comments":[]}\nDone in 2s\n';
    expect(parseJsonLoose(text)).toEqual({ status: "success", comments: [] });
  });

  it("parses arrays", () => {
    expect(parseJsonLoose("progress\n[1,2]\n")).toEqual([1, 2]);
  });

  it("throws a truncated snippet on garbage", () => {
    try {
      parseJsonLoose("not json at all");
      throw new Error("expected a throw");
    } catch (error) {
      expect(error).toBeInstanceOf(OcrError);
      expect((error as OcrError).kind).toBe("parse");
    }
  });
});

describe("session id extraction", () => {
  it("reads the --resume hint from stderr", () => {
    const stderr =
      "interrupted\nSession: 123e4567-e89b-12d3-a456-426614174000 (retry with: --resume 123e4567-e89b-12d3-a456-426614174000)";
    expect(extractSessionId("", stderr)).toBe("123e4567-e89b-12d3-a456-426614174000");
  });

  it("reads session_id from JSON text", () => {
    expect(extractSessionId('{"session_id":"123e4567-e89b-12d3-a456-426614174000"}')).toBe(
      "123e4567-e89b-12d3-a456-426614174000",
    );
  });

  it("returns undefined when no id exists", () => {
    expect(extractSessionId("no ids here", "")).toBeUndefined();
  });
});

describe("preview parsing", () => {
  it("parses ocr review --preview JSON", () => {
    const preview = parsePreview({
      files: [{ path: "a.ts", status: "modified", insertions: 2, deletions: 1, will_review: true }],
      total_insertions: 2,
      total_deletions: 1,
      total_files: 1,
      reviewable_count: 1,
      excluded_count: 0,
    });
    expect(preview.files[0]?.path).toBe("a.ts");
    expect(preview.files[0]?.willReview).toBe(true);
    expect(preview.reviewableCount).toBe(1);
  });

  it("parses ocr delegate preview JSON", () => {
    const preview = parsePreview({
      schema_version: "1",
      mode: "workspace",
      repository: "/repo",
      total_files: 2,
      reviewable_count: 2,
      excluded_count: 0,
      total_insertions: 3,
      total_deletions: 0,
      reviewable_files: [
        { path: "a.ts", status: "modified", insertions: 2, deletions: 0 },
        { path: "b.ts", status: "added", insertions: 1, deletions: 0 },
      ],
      excluded_files: [],
    });
    expect(preview.mode).toBe("workspace");
    expect(preview.repository).toBe("/repo");
    expect(preview.files.map((f) => f.path)).toEqual(["a.ts", "b.ts"]);
  });
});

describe("finding ordering and confidence", () => {
  const findings = [
    { path: "b.ts", content: "b", severity: "low" as const, startLine: 1, endLine: 1 },
    { path: "a.ts", content: "a", severity: "critical" as const, startLine: 9, endLine: 9 },
    { path: "a.ts", content: "c", severity: "high" as const, startLine: 2, endLine: 2 },
    { path: "c.ts", content: "d", severity: "medium" as const, startLine: 4, endLine: 4 },
  ];

  it("defaults to critical+high", () => {
    expect(filterFindings(findings, "high").map((f) => f.content)).toEqual(["a", "c"]);
    expect(filterFindings(findings, "all")).toHaveLength(4);
  });

  it("sorts by severity then file then line", () => {
    expect(sortFindings(findings).map((f) => f.content)).toEqual(["a", "c", "d", "b"]);
  });

  it("does not mutate the input", () => {
    const before = [...findings];
    sortFindings(findings);
    expect(findings).toEqual(before);
  });
});
