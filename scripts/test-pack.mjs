#!/usr/bin/env node
/**
 * Packaging E2E smoke test (`pnpm run test:pack`).
 *
 * Packs the real npm tarball with `pnpm pack`, extracts it to an isolated temp
 * directory, verifies the shipped file list (and that no test/dev files leaked),
 * and loads the extracted extension & skill through `@earendil-works/pi-coding-agent`.
 */

import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { discoverAndLoadExtensions, loadSkillsFromDir } from "@earendil-works/pi-coding-agent";

const run = promisify(execFile);
const repoRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));

function assert(condition, message) {
  if (!condition) throw new Error(`test:pack failed: ${message}`);
}

const workDir = await mkdtemp(join(tmpdir(), "pi-ocr-pack-e2e-"));
const agentDir = join(workDir, "agent");

try {
  await run("pnpm", ["pack", "--pack-destination", workDir], { cwd: repoRoot });

  const entries = await readdir(workDir);
  const tarball = entries.find((name) => name.endsWith(".tgz"));
  assert(tarball !== undefined, `no .tgz produced in ${workDir}`);

  const extractDir = join(workDir, "extracted");
  await run("mkdir", ["-p", extractDir]);
  await run("tar", ["-xzf", join(workDir, tarball), "-C", extractDir]);

  const pkgDir = join(extractDir, "package");
  for (const required of [
    "package.json",
    "src/index.ts",
    "skills/open-codereview/SKILL.md",
    "assets/icon.svg",
    "README.md",
    "CHANGELOG.md",
  ]) {
    assert(existsSync(join(pkgDir, required)), `missing required packaged file: ${required}`);
  }
  for (const forbidden of ["tests", "docs", ".github", "scripts"]) {
    assert(!existsSync(join(pkgDir, forbidden)), `dev directory leaked into tarball: ${forbidden}`);
  }

  const loaded = await discoverAndLoadExtensions(
    [join(pkgDir, "src", "index.ts")],
    pkgDir,
    agentDir,
  );
  assert(
    loaded.errors.length === 0,
    `pi extension loader reported errors: ${JSON.stringify(loaded.errors)}`,
  );
  assert(loaded.extensions.length === 1, `expected 1 extension, got ${loaded.extensions.length}`);

  const ext = loaded.extensions[0];
  assert(ext.tools.size === 9, `expected 9 tools, got ${ext.tools.size}`);
  assert(ext.commands.size === 13, `expected 13 commands, got ${ext.commands.size}`);

  const skills = loadSkillsFromDir({ dir: join(pkgDir, "skills"), source: "package" });
  assert(
    skills.diagnostics.length === 0,
    `skill loader reported diagnostics: ${JSON.stringify(skills.diagnostics)}`,
  );
  assert(
    skills.skills.some((skill) => skill.name === "open-codereview"),
    "bundled open-codereview skill not discovered from tarball",
  );

  console.log(
    `[test:pack] OK: ${tarball} — ${ext.tools.size} tools, ${ext.commands.size} commands, ${skills.skills.length} skill(s) verified.`,
  );
} finally {
  await rm(workDir, { recursive: true, force: true });
}
