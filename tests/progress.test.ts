import { describe, expect, it } from "vite-plus/test";
import {
  createProgressSink,
  progressStatus,
  stripAnsi,
  type ProgressDetail,
} from "../src/progress.ts";

const RED = "\u001B[31m";
const RESET = "\u001B[0m";

describe("stripAnsi", () => {
  it("removes colour codes ocr writes around progress lines", () => {
    expect(stripAnsi(`${RED}[ocr] reviewing${RESET}`)).toBe("[ocr] reviewing");
  });
});

describe("progressStatus", () => {
  it("ignores lines that are not ocr progress", () => {
    expect(progressStatus("random output", "phases")).toBeUndefined();
    expect(progressStatus("[ocr]", "phases")).toBeUndefined();
  });

  it("returns nothing when progress is off", () => {
    expect(progressStatus("[ocr] 6 file(s) changed, reviewing 5", "off")).toBeUndefined();
  });

  it("summarises the file count into a short status", () => {
    expect(progressStatus("[ocr] 6 file(s) changed, reviewing 5 in /tmp/repo", "phases")).toBe(
      "reviewing 5 file(s)",
    );
  });

  it("names the group being reviewed by its basename", () => {
    expect(
      progressStatus(
        '[ocr] Skipping plan phase for group "src/layouts/Layout.astro,src/pages/index.md"',
        "phases",
      ),
    ).toBe("reviewing Layout.astro");
  });

  it("keeps the round number with the group", () => {
    expect(
      progressStatus('[ocr] Round 1/2 added no new findings for group "src/utils/a.ts"', "phases"),
    ).toBe("Round 1/2 · a.ts");
  });

  it("reports completed plans", () => {
    expect(progressStatus('[ocr] Plan completed for group "src/utils/a.ts"', "phases")).toBe(
      "planned a.ts",
    );
  });

  it("stays quiet about filtered files", () => {
    expect(progressStatus("[ocr] Skipping src/a.ts — filtered by rule", "phases")).toBeUndefined();
    expect(
      progressStatus("[ocr] Filtered 1 file(s) by include/exclude rules", "phases"),
    ).toBeUndefined();
  });

  it("hides agent tool calls unless detail is requested", () => {
    const line = "[ocr]   ▶ code_search search_text=foo";
    expect(progressStatus(line, "phases")).toBeUndefined();
    expect(progressStatus(line, "detail")).toBe("▶ code_search search_text=foo");
    expect(progressStatus("[ocr]   ✔ file_read (29ms)", "detail")).toBe("✔ file_read (29ms)");
  });

  it("clips long statuses so the footer stays one line", () => {
    const long = `[ocr] ${"x".repeat(200)}`;
    const status = progressStatus(long, "phases") ?? "";
    expect(status.length).toBe(72);
    expect(status.endsWith("…")).toBe(true);
  });
});

describe("createProgressSink", () => {
  const run = (detail: ProgressDetail, lines: string[], times: number[]): string[] => {
    const emitted: string[] = [];
    let clock = 0;
    const sink = createProgressSink((text) => emitted.push(text), {
      detail,
      prefix: "ocr review: ",
      intervalMs: 100,
      now: () => clock,
    });
    lines.forEach((line, index) => {
      clock = times[index] ?? clock;
      sink.push(line);
    });
    sink.flush();
    return emitted;
  };

  it("prefixes and forwards the first status immediately", () => {
    const out = run("phases", ["[ocr] 6 file(s) changed, reviewing 5"], [0]);
    expect(out).toEqual(["ocr review: reviewing 5 file(s)"]);
  });

  it("coalesces bursts down to the newest status", () => {
    const out = run(
      "phases",
      [
        "[ocr] 6 file(s) changed, reviewing 5",
        '[ocr] Plan completed for group "src/a.ts"',
        '[ocr] Plan completed for group "src/b.ts"',
      ],
      [0, 10, 20],
    );
    // First line is immediate; the burst collapses to the last one on flush.
    expect(out).toEqual(["ocr review: reviewing 5 file(s)", "ocr review: planned b.ts"]);
  });

  it("emits again once the interval has elapsed", () => {
    const out = run(
      "phases",
      ['[ocr] Plan completed for group "src/a.ts"', '[ocr] Plan completed for group "src/b.ts"'],
      [0, 500],
    );
    expect(out).toEqual(["ocr review: planned a.ts", "ocr review: planned b.ts"]);
  });

  it("emits nothing when progress is off", () => {
    expect(run("off", ["[ocr] 6 file(s) changed, reviewing 5"], [0])).toEqual([]);
  });
});

describe("stripAnsi", () => {
  it("removes private-mode CSI and OSC sequences", () => {
    expect(stripAnsi("\u001B[?25lhi\u001B]0;title\u0007 there")).toBe("hi there");
  });
});

describe("progressStatus target shortening", () => {
  it("keeps only the basename of a Windows-style group path", () => {
    expect(
      progressStatus('[ocr] Plan completed for group "src\\utils\\a.ts, b.ts"', "phases"),
    ).toBe("planned a.ts");
  });

  it("reports the review scope without the leading file count", () => {
    expect(progressStatus("[ocr] 3 file(s) changed, reviewing 7", "phases")).toBe(
      "reviewing 7 file(s)",
    );
  });

  it("labels a round with the group basename", () => {
    expect(progressStatus('[ocr] Round 2/5 for group "src/a.ts"', "phases")).toBe(
      "Round 2/5 · a.ts",
    );
  });

  it("labels a round without a group by the round number", () => {
    expect(progressStatus("[ocr] Round 2/5", "phases")).toBe("Round 2/5");
  });
});
