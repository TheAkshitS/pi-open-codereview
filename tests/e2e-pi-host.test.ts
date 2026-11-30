/**
 * Real `@earendil-works/pi-coding-agent` host E2E:
 *
 * Loads `./src/index.ts` through pi's actual `discoverAndLoadExtensions`
 * loader (jiti + ExtensionAPI runtime) and `./skills` through pi's actual
 * `loadSkillsFromDir` parser — proving real host compatibility beyond a
 * hand-rolled fake pi object.
 */

import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { discoverAndLoadExtensions, loadSkillsFromDir } from "@earendil-works/pi-coding-agent";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

const repoRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));

describe("real pi host extension and skill loading E2E", () => {
  let emptyAgentDir = "";

  beforeAll(async () => {
    emptyAgentDir = await mkdtemp(join(tmpdir(), "ocr-pi-agent-dir-"));
  });

  afterAll(async () => {
    await rm(emptyAgentDir, { recursive: true, force: true });
  });

  it("loads ./src/index.ts through pi's real extension loader with zero errors", async () => {
    const entry = join(repoRoot, "src", "index.ts");
    const loaded = await discoverAndLoadExtensions([entry], repoRoot, emptyAgentDir);

    expect(loaded.errors).toEqual([]);
    expect(loaded.extensions).toHaveLength(1);

    const ext = loaded.extensions[0];
    expect(ext).toBeDefined();

    const toolNames = [...(ext?.tools.keys() ?? [])].sort();
    expect(toolNames).toEqual(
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

    const commandNames = [...(ext?.commands.keys() ?? [])].sort();
    expect(commandNames).toEqual(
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

    const shutdownHandlers = ext?.handlers.get("session_shutdown") ?? [];
    expect(shutdownHandlers.length).toBeGreaterThan(0);
  });

  it("loads bundled skills through pi's real skill loader with zero diagnostics", () => {
    const skillsDir = join(repoRoot, "skills");
    const result = loadSkillsFromDir({ dir: skillsDir, source: "package" });

    expect(result.diagnostics).toEqual([]);
    expect(result.skills.map((skill) => skill.name)).toContain("open-codereview");
    const ocrSkill = result.skills.find((skill) => skill.name === "open-codereview");
    expect(ocrSkill?.description.length).toBeGreaterThan(20);
  });

  it("declares valid pi manifest paths in package.json", async () => {
    const pkg = JSON.parse(await readFile(join(repoRoot, "package.json"), "utf8")) as {
      exports?: Record<string, string>;
      pi?: { extensions?: string[]; skills?: string[] };
    };

    expect(pkg.exports?.["."]).toBe("./src/index.ts");
    for (const rel of [...(pkg.pi?.extensions ?? []), ...(pkg.pi?.skills ?? [])]) {
      expect(existsSync(resolve(repoRoot, rel))).toBe(true);
    }
  });
});
