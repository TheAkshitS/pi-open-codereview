/**
 * Integration tests against the real `ocr` binary.
 *
 * Only deterministic commands are exercised (preview / delegate / rules).
 * LLM-dependent tests are skipped when `ocr llm test` fails, because the local
 * OCR config may point at an expired key.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { execFile } from "node:child_process";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { probeGit, probeOcr } from "../src/cli.ts";
import {
  buildDelegatePacket,
  checkRules,
  mergeRuleGroups,
  performReviewPreview,
  testLlm,
} from "../src/modes.ts";
import { nodeHost } from "./helpers.ts";

const run = promisify(execFile);
const cwd = await mkdtemp(join(tmpdir(), "ocr-integration-"));

const ocr = await probeOcr(nodeHost, cwd);
const git = await probeGit(nodeHost, cwd);
const llm = ocr.available ? await testLlm({ host: nodeHost, cwd }) : { ok: false, output: "ocr missing" };

beforeAll(async () => {
  if (!ocr.available) return;
  await run("git", ["init", "-q"], { cwd });
  await run("git", ["config", "user.email", "ocr@example.com"], { cwd });
  await run("git", ["config", "user.name", "OCR Test"], { cwd });
  await writeFile(join(cwd, "auth.js"), "function login(u, p) { return u === p }\n", "utf8");
  await writeFile(join(cwd, "math.js"), "export const add = (a, b) => a + b\n", "utf8");
  await run("git", ["add", "-A"], { cwd });
  await run("git", ["commit", "-qm", "init"], { cwd });
  await writeFile(join(cwd, "auth.js"), "function login(u, p) { return true }\n", "utf8");
  await writeFile(join(cwd, "math.js"), "export const add = (a, b) => a - b\n", "utf8");
  await writeFile(join(cwd, "new.js"), "export const token = 'hardcoded'\n", "utf8");
});

afterAll(async () => {
  const { rm } = await import("node:fs/promises");
  await rm(cwd, { recursive: true, force: true });
});

describe("toolchain", () => {
  it("has ocr and git >= 2.41", () => {
    expect(ocr.available).toBe(true);
    expect(git.available).toBe(true);
    expect(git.supported).toBe(true);
  });
});

describe("deterministic ocr endpoints", () => {
  it("review --preview lists workspace changes including untracked files", async () => {
    const outcome = await performReviewPreview({ host: nodeHost, cwd }, {});
    const paths = outcome.preview.files.map((f) => f.path);
    expect(paths).toContain("auth.js");
    expect(paths).toContain("math.js");
    expect(paths).toContain("new.js");
    expect(outcome.preview.reviewableCount).toBeGreaterThanOrEqual(3);
    expect(outcome.command[0]).toBe("ocr");
    expect(outcome.command).toContain("--preview");
  });

  it("review --preview resolves a commit scope", async () => {
    const outcome = await performReviewPreview({ host: nodeHost, cwd }, { commit: "HEAD" });
    expect(outcome.preview.files.map((f) => f.path)).toContain("auth.js");
  });

  it("delegate mode gathers files, rules and a diff without an LLM", async () => {
    const packet = await buildDelegatePacket({ host: nodeHost, cwd }, {});
    expect(packet.files.length).toBeGreaterThanOrEqual(3);
    expect(packet.rules.length).toBeGreaterThan(0);
    expect(mergeRuleGroups([]).length).toBe(0);
    expect(packet.diff).toContain("+function login(u, p) { return true }");
    expect(packet.diff).toContain("new.js");
    expect(packet.diffTruncated).toBe(false);
  });

  it("delegate rule resolves the same rules through a direct call", async () => {
    const { groups } = await (await import("../src/modes.ts")).fetchRuleGroups(
      { host: nodeHost, cwd },
      ["auth.js"],
      {},
    );
    expect(groups.length).toBeGreaterThan(0);
    expect(groups[0]?.rule.length).toBeGreaterThan(50);
    expect(groups[0]?.files).toContain("auth.js");
  });

  it("rules check shows the effective rule for a file", async () => {
    const results = await checkRules({ host: nodeHost, cwd }, ["auth.js"]);
    expect(results[0]?.ok).toBe(true);
    expect(results[0]?.text).toContain("File: auth.js");
    expect(results[0]?.text).toContain("Rule:");
  });
});

describe("LLM-dependent endpoints", () => {
  it.skipIf(!llm.ok)("ocr llm test passes (skipped when the local key is invalid)", () => {
    expect(llm.ok).toBe(true);
  });
});
