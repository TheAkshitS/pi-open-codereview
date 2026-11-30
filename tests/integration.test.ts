/**
 * Integration tests split into two suites:
 *
 * - Offline: a committed fake `ocr` at the process boundary (OCR_BIN) proves the
 *   real argv builder and `--output` JSON reader without an installed binary.
 * - Live: the real `ocr` binary, only when OCR_LIVE=1.
 *
 * Live tests are deterministic where they can be (preview / delegate / rules).
 * The LLM test skips itself when `ocr llm test` fails, because the local OCR
 * config may point at an expired key.
 */

import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import {
  buildAuthStatusArgs,
  buildReviewArgs,
  buildSessionListArgs,
  parseReview,
  probeGit,
  probeOcr,
  runOcr,
  runOcrJson,
} from "../src/cli.ts";
import {
  buildDelegatePacket,
  checkRules,
  mergeRuleGroups,
  performReview,
  performReviewPreview,
  performScan,
  performScanPreview,
  scaffoldRuleFile,
  testLlm,
} from "../src/modes.ts";
import { parseSessionList } from "../src/actions.ts";
import { OcrError } from "../src/types.ts";
import { FAKE_OCR_BIN, nodeHost, readFakeOcrArgvLog, readFixture, useFakeOcr } from "./helpers.ts";

const run = promisify(execFile);
const live = process.env.OCR_LIVE === "1";
const originalOcrBin = process.env.OCR_BIN;

async function initRepo(cwd: string): Promise<void> {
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
}

describe("fake ocr integration (offline)", () => {
  let cwd = "";
  let argvDir = "";
  let argvLog = "";
  let restoreEnv: (() => void) | undefined;

  beforeAll(async () => {
    cwd = await mkdtemp(join(tmpdir(), "ocr-fake-integration-"));
    argvDir = await mkdtemp(join(tmpdir(), "ocr-fake-argv-"));
    argvLog = join(argvDir, "argv.log");
    restoreEnv = useFakeOcr("auto", argvLog);
    await initRepo(cwd);
  });

  afterAll(async () => {
    restoreEnv?.();
    await rm(cwd, { recursive: true, force: true });
    await rm(argvDir, { recursive: true, force: true });
  });

  it("passes the exact review argv and parses findings from the --output fixture", async () => {
    const output = join(argvDir, "review.json");
    const fixture = await readFixture("review-1.14.json");
    const outcome = await runOcrJson(nodeHost, (file) => buildReviewArgs({}, file), {
      cwd,
      output,
    });
    const expectedArgs = ["review", "--format", "json", "--audience", "agent", "--output", output];
    expect(outcome.result.args).toEqual(expectedArgs);
    expect(outcome.outputFile).toBe(output);
    expect(outcome.result.stdout).toBe("");
    expect(JSON.parse(await readFile(output, "utf8")) as unknown).toEqual(fixture);
    expect(outcome.json).toEqual(fixture);

    const logged = await readFakeOcrArgvLog(argvLog);
    expect(logged.at(-1)?.argv).toEqual(expectedArgs);

    const parsed = parseReview(outcome.json);
    expect(parsed.findings.map((finding) => finding.path)).toEqual(["src/auth.js", "math.js"]);
  });

  it("performReview keeps only critical/high findings by default", async () => {
    const outcome = await performReview({ host: nodeHost, cwd }, {});
    expect(outcome.command[0]).toBe(FAKE_OCR_BIN);
    expect(outcome.command).toContain("--output");
    expect(outcome.command).toContain("--format");
    expect(outcome.findings.map((finding) => finding.path)).toEqual(["src/auth.js"]);
    expect(outcome.allFindings).toHaveLength(2);
    expect(outcome.parsed.summary?.filesReviewed).toBe(2);
    expect(outcome.failed).toBe(false);
  });

  it("performScan parses the scan fixture", async () => {
    const outcome = await performScan({ host: nodeHost, cwd }, { path: "src" });
    expect(outcome.command[0]).toBe(FAKE_OCR_BIN);
    expect(outcome.command.slice(1, 4)).toEqual(["scan", "--path", "src"]);
    expect(outcome.findings.map((finding) => finding.path)).toEqual(["src/scan.js"]);
  });

  it("review --preview lists workspace files from the fake payload", async () => {
    const outcome = await performReviewPreview({ host: nodeHost, cwd }, {});
    expect(outcome.preview.files.map((file) => file.path)).toEqual([
      "auth.js",
      "math.js",
      "new.js",
    ]);
    expect(outcome.preview.reviewableCount).toBe(3);
    expect(outcome.command).toContain("--preview");
    expect(outcome.command).toContain("--output");
  });

  it("review --preview passes a commit scope through to argv", async () => {
    const outcome = await performReviewPreview({ host: nodeHost, cwd }, { commit: "HEAD" });
    expect(outcome.command).toContain("--commit");
    expect(outcome.command).toContain("HEAD");
    expect(outcome.preview.files.map((file) => file.path)).toContain("auth.js");
  });

  it("delegate mode gathers files, rules and a diff without an LLM", async () => {
    const packet = await buildDelegatePacket({ host: nodeHost, cwd }, {});
    expect(packet.files.map((file) => file.path)).toEqual(["auth.js", "math.js", "new.js"]);
    expect(packet.rules).toHaveLength(1);
    expect(packet.rules[0]?.rule).toContain("constant-time comparison");
    expect(mergeRuleGroups([]).length).toBe(0);
    expect(packet.diff).toContain("+function login(u, p) { return true }");
    expect(packet.diff).toContain("new.js");
    expect(packet.diffTruncated).toBe(false);
    expect(packet.mode).toBe("workspace");
  });

  it("rules check shows the effective rule for a file", async () => {
    const results = await checkRules({ host: nodeHost, cwd }, ["auth.js"]);
    expect(results[0]?.ok).toBe(true);
    expect(results[0]?.text).toContain("File: auth.js");
    expect(results[0]?.text).toContain("Rule:");
  });

  it("surfaces malformed JSON as a parse error", async () => {
    const restoreScenario = useFakeOcr("malformed");
    try {
      const error = await performReview({ host: nodeHost, cwd }, {}).catch(
        (caught: unknown) => caught,
      );
      expect(error).toBeInstanceOf(OcrError);
      expect((error as OcrError).kind).toBe("parse");
    } finally {
      restoreScenario();
    }
  });

  it("surfaces a non-zero exit with stderr and a resume hint", async () => {
    const restoreScenario = useFakeOcr("fail");
    try {
      const error = await performReview({ host: nodeHost, cwd }, {}).catch(
        (caught: unknown) => caught,
      );
      expect(error).toBeInstanceOf(OcrError);
      expect((error as OcrError).kind).toBe("exit");
      expect((error as OcrError).message).toContain("deliberate failure");
      expect((error as OcrError).hint).toContain("--resume");
    } finally {
      restoreScenario();
    }
  });

  it("parses a future 1.15-shaped payload with findings and camelCase summary", async () => {
    const restoreScenario = useFakeOcr("review-1.15");
    try {
      const outcome = await performReview({ host: nodeHost, cwd }, {}, { confidence: "all" });
      expect(outcome.findings.map((finding) => finding.path)).toEqual(["src/auth.js", "math.js"]);
      expect(outcome.parsed.summary?.filesReviewed).toBe(2);
      expect(outcome.parsed.warnings[0]?.message).toBe("new warning shape");
      expect(outcome.failed).toBe(false);
    } finally {
      restoreScenario();
    }
  });
});

if (!live) {
  console.info("[integration] live ocr tests skipped: set OCR_LIVE=1 to run them.");
}

describe.skipIf(!live)("live ocr integration", () => {
  let cwd = "";
  let ocr: Awaited<ReturnType<typeof probeOcr>> | undefined;
  let git: Awaited<ReturnType<typeof probeGit>> | undefined;
  let llm: Awaited<ReturnType<typeof testLlm>> | undefined;

  beforeAll(async () => {
    // The offline suite restores the environment, but be explicit: live means live.
    if (originalOcrBin === undefined) delete process.env.OCR_BIN;
    else process.env.OCR_BIN = originalOcrBin;
    delete process.env.FAKE_OCR_SCENARIO;
    delete process.env.FAKE_OCR_ARGV_LOG;

    cwd = await mkdtemp(join(tmpdir(), "ocr-integration-"));
    ocr = await probeOcr(nodeHost, cwd);
    git = await probeGit(nodeHost, cwd);
    llm = ocr.available ? await testLlm({ host: nodeHost, cwd }) : undefined;
    if (!ocr.available) return;
    await initRepo(cwd);
  });

  afterAll(async () => {
    await rm(cwd, { recursive: true, force: true });
  });

  it("has ocr and git >= 2.41", () => {
    expect(ocr?.available).toBe(true);
    expect(git?.available).toBe(true);
    expect(git?.supported).toBe(true);
  });

  describe("deterministic ocr endpoints", () => {
    it("review --preview lists workspace changes including untracked files", async () => {
      const outcome = await performReviewPreview({ host: nodeHost, cwd }, {});
      const paths = outcome.preview.files.map((file) => file.path);
      expect(paths).toContain("auth.js");
      expect(paths).toContain("math.js");
      expect(paths).toContain("new.js");
      expect(outcome.preview.reviewableCount).toBeGreaterThanOrEqual(3);
      expect(outcome.command[0]).toBe(originalOcrBin ?? "ocr");
      expect(outcome.command).toContain("--preview");
    });

    it("review --preview resolves a commit scope", async () => {
      const outcome = await performReviewPreview({ host: nodeHost, cwd }, { commit: "HEAD" });
      expect(outcome.preview.files.map((file) => file.path)).toContain("auth.js");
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
      const { groups } = await (
        await import("../src/modes.ts")
      ).fetchRuleGroups({ host: nodeHost, cwd }, ["auth.js"], {});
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

    it("scan --preview lists scannable files against the real ocr binary", async () => {
      const outcome = await performScanPreview({ host: nodeHost, cwd }, { path: "." });
      const paths = outcome.preview.files.map((file) => file.path);
      expect(paths).toContain("auth.js");
      expect(outcome.preview.reviewableCount).toBeGreaterThanOrEqual(1);
    });

    it("rules scaffold produces a valid rule.json accepted by real ocr rules check", async () => {
      const scaffolded = await scaffoldRuleFile({ cwd, scope: "project" });
      expect(scaffolded.created).toBe(true);
      const results = await checkRules({ host: nodeHost, cwd }, ["auth.js"]);
      expect(results[0]?.ok).toBe(true);
      expect(results[0]?.text).toContain("File: auth.js");
    });

    it("session list --json matches parseSessionList contract", async () => {
      const result = await runOcr(nodeHost, buildSessionListArgs({ json: true, repo: cwd }), {
        cwd,
      });
      expect(result.code).toBe(0);
      const parsedJson = JSON.parse(result.stdout.trim() || "[]") as unknown;
      const parsed = parseSessionList(parsedJson as never);
      expect(Array.isArray(parsed.sessions)).toBe(true);
    });

    it("auth status runs read-only without erroring or prompting", async () => {
      const result = await runOcr(nodeHost, buildAuthStatusArgs(), { cwd });
      expect(result.stdout.length + result.stderr.length).toBeGreaterThan(0);
    });
  });

  describe("LLM-dependent endpoints", () => {
    it("ocr llm test passes (skipped when the local key is invalid)", ({ skip }) => {
      if (llm?.ok !== true) skip();
      expect(llm?.ok).toBe(true);
    });
  });
});
