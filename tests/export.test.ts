import { describe, expect, it } from "vite-plus/test";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { reviewAction, fixAction } from "../src/actions.ts";
import { presentFindings } from "../src/ui.ts";
import type { ExecHost, Finding } from "../src/types.ts";
import { fixturePath } from "./helpers.ts";

/** Host that answers `ocr review` by writing the 1.14 fixture to `--output`. */
function fixtureHost(): ExecHost {
  return {
    async exec(_command, args) {
      const index = args.indexOf("--output");
      const output = index >= 0 ? args[index + 1] : undefined;
      if (output === undefined) return { stdout: "{}", stderr: "", code: 0 };
      await writeFile(output, await readFile(fixturePath("review-1.14.json")), "utf8");
      return { stdout: "", stderr: "", code: 0 };
    },
  };
}

describe("review report export", () => {
  it("writes SARIF and Markdown and reports both paths", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "ocr-export-"));
    const sarifPath = join(cwd, "out.sarif");
    const mdPath = join(cwd, "out.md");
    const outcome = await reviewAction(
      { host: fixtureHost(), cwd },
      { confidence: "all", sarif: sarifPath, saveMd: mdPath },
    );

    expect(outcome.isError).toBe(false);
    expect(outcome.text).toContain("Report(s):");
    expect(outcome.details.reports).toHaveLength(2);

    const sarif = JSON.parse(await readFile(sarifPath, "utf8")) as {
      version: string;
      runs: { results: { level: string }[] }[];
    };
    expect(sarif.version).toBe("2.1.0");
    expect(sarif.runs[0]?.results.length).toBeGreaterThan(0);

    const md = await readFile(mdPath, "utf8");
    expect(md).toContain("src/auth.js:2");
    expect(md).toContain("**CRITICAL** (security)");
    expect((await stat(sarifPath)).mode & 0o777).toBe(0o600);
    expect((await stat(mdPath)).mode & 0o777).toBe(0o600);
  });

  it("warns about an unsafe export path instead of crashing", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "ocr-export-"));
    try {
      const outcome = await reviewAction(
        { host: fixtureHost(), cwd },
        { confidence: "all", sarif: "-bad.sarif", saveMd: "bad\u0000.md" },
      );
      expect(outcome.isError).toBe(false);
      expect(outcome.details.reports).toEqual([]);
      expect(outcome.details.exportWarnings).toHaveLength(2);
      expect(outcome.text).toContain("Could not write SARIF");
      expect(outcome.text).toContain("Could not write Markdown");
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("refuses to export a preview and never runs ocr", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "ocr-export-"));
    const host: ExecHost = {
      async exec() {
        throw new Error("ocr must not run for an invalid preview export");
      },
    };
    const outcome = await reviewAction(
      { host, cwd },
      { confidence: "all", preview: true, sarif: join(cwd, "out.sarif") },
    );
    expect(outcome.isError).toBe(true);
    expect(outcome.text).toContain("--preview has no findings to export");
  });

  it("always writes at least one finding, even if only low severity matched", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "ocr-export-"));
    const outcome = await reviewAction(
      { host: fixtureHost(), cwd },
      { confidence: "high", sarif: join(cwd, "out.sarif") },
    );
    expect(outcome.details.reports).toHaveLength(1);
    const sarif = JSON.parse(await readFile(join(cwd, "out.sarif"), "utf8")) as {
      runs: { results: { level: string }[] }[];
    };
    expect(sarif.runs[0]?.results.every((r) => r.level === "error")).toBe(true);
  });
});

describe("fix summary", () => {
  it("labels the count with the applied confidence filter, not all findings", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "ocr-export-"));
    const outcome = await fixAction(
      { host: fixtureHost(), cwd },
      { confidence: "high", dryRun: true },
    );
    // The fixture has two findings (critical + low); only the critical one is high.
    expect(outcome.text).toContain("1 high-confidence finding");
    expect(outcome.text).not.toContain("2 high-confidence");
  });

  it("reports a failed write as an error with details", async () => {
    const root = await mkdtemp(join(tmpdir(), "ocr-export-"));
    try {
      // A 255-byte file name makes the O_EXCL temp name too long, so the planned
      // edit cannot be written even though the file itself is readable.
      const longName = `${"a".repeat(252)}.js`;
      const payload = {
        schema_version: "1",
        status: "success",
        comments: [
          {
            path: longName,
            content: "Replace the constant.",
            severity: "critical",
            category: "bug",
            start_line: 1,
            end_line: 1,
            existing_code: "const value = 1",
            suggestion_code: "const value = 2",
          },
        ],
      };
      const host: ExecHost = {
        async exec(_command, args) {
          const index = args.indexOf("--output");
          if (index >= 0) {
            const output = args[index + 1];
            if (output !== undefined) await writeFile(output, JSON.stringify(payload), "utf8");
          }
          return { stdout: "", stderr: "", code: 0 };
        },
      };
      await writeFile(join(root, longName), "const value = 1\n", "utf8");

      const outcome = await fixAction({ host, cwd: root }, { repo: root, confidence: "high" });
      expect(outcome.isError).toBe(true);
      expect(outcome.text).toContain("failed 1");
      expect(outcome.details.failed).toEqual([
        expect.objectContaining({
          path: longName,
          reason: expect.stringContaining("write failed"),
        }),
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("findings navigator code context", () => {
  it("reads --repo-scoped findings from the workspace root, not cwd", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "ocr-nav-cwd-"));
    const workspace = await mkdtemp(join(tmpdir(), "ocr-nav-ws-"));
    try {
      await mkdir(join(cwd, "src"), { recursive: true });
      await mkdir(join(workspace, "src"), { recursive: true });
      await writeFile(join(cwd, "src", "auth.js"), "// cwd copy\nconst cwdOnly = true;\n", "utf8");
      await writeFile(
        join(workspace, "src", "auth.js"),
        "// workspace copy\nconst workspaceOnly = true;\n",
        "utf8",
      );

      const widgets: string[][] = [];
      let step = 0;
      const ui = {
        async select(_title: string, options: string[]) {
          step += 1;
          if (step === 1) return options[0];
          if (step === 2) return "📄 Show code context";
          if (step === 3) return "← Back";
          return "Done";
        },
        async confirm() {
          return false;
        },
        notify() {},
        setStatus() {},
        setWidget(_key: string, content: string[] | undefined) {
          if (content !== undefined) widgets.push(content);
        },
        setEditorText() {},
      };
      const finding: Finding = {
        path: "src/auth.js",
        content: "Check this login.",
        severity: "critical",
        startLine: 2,
        endLine: 2,
      };

      await presentFindings(ui, [finding], { cwd, workspace });
      const shown = widgets.flat().join("\n");
      expect(shown).toContain("workspaceOnly");
      expect(shown).not.toContain("cwdOnly");
    } finally {
      await rm(cwd, { recursive: true, force: true });
      await rm(workspace, { recursive: true, force: true });
    }
  });
});
