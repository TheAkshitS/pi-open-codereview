#!/usr/bin/env node
/**
 * Process-boundary fake for `gh` (GitHub CLI).
 *
 * Tests put a temp bin dir containing a `gh` symlink to this script at the
 * front of PATH so `src/modes.ts` exercises real `child_process` spawning,
 * argv arrays, temp payload files (`--input`), 422 body-only fallback and
 * error redaction without network access or an installed `gh`.
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const argv = process.argv.slice(2);
const argvLog = process.env.FAKE_GH_ARGV_LOG;
const postMode = process.env.FAKE_GH_POST_MODE ?? "ok"; // ok | 422-then-ok | network-error
const stateDir = process.env.FAKE_GH_STATE_DIR;

function readInputPayload() {
  const index = argv.indexOf("--input");
  const file = index >= 0 ? argv[index + 1] : undefined;
  if (file !== undefined && existsSync(file)) {
    return JSON.parse(readFileSync(file, "utf8"));
  }
  return undefined;
}

if (argvLog !== undefined && argvLog.length > 0) {
  mkdirSync(dirname(argvLog), { recursive: true });
  const payload = readInputPayload();
  appendFileSync(
    argvLog,
    `${JSON.stringify({ argv, cwd: process.cwd(), ...(payload !== undefined ? { payload } : {}) })}\n`,
    "utf8",
  );
}

const [command, subcommand] = argv;

if (command === "--version") {
  process.stdout.write("gh version 2.60.0 (fake)\n");
  process.exit(0);
}

if (command === "repo" && subcommand === "view") {
  process.stdout.write(JSON.stringify({ nameWithOwner: "acme/shop" }));
  process.exit(0);
}

if (command === "pr" && subcommand === "view") {
  process.stdout.write(
    JSON.stringify({
      number: 42,
      title: "Fix auth bypass",
      body: "Tightens login check.",
      baseRefName: "main",
      headRefName: "feat/auth",
      url: "https://github.com/acme/shop/pull/42",
    }),
  );
  process.exit(0);
}

if (command === "api") {
  const counterFile = stateDir ? join(stateDir, "api-calls.txt") : undefined;
  const attempt =
    counterFile !== undefined && existsSync(counterFile)
      ? (Number.parseInt(readFileSync(counterFile, "utf8").trim(), 10) || 0) + 1
      : 1;
  if (counterFile !== undefined) {
    mkdirSync(dirname(counterFile), { recursive: true });
    writeFileSync(counterFile, `${String(attempt)}\n`, "utf8");
  }

  if (postMode === "422-then-ok" && attempt === 1) {
    process.stderr.write("gh: Validation Failed (HTTP 422) line is not part of the diff\n");
    process.exit(1);
  }
  if (postMode === "network-error") {
    process.stderr.write(
      "gh: dial tcp: lookup api.github.com failed (token=ghp_superSecretToken123456)\n",
    );
    process.exit(1);
  }
  process.stdout.write(JSON.stringify({ id: 9001, state: "COMMENTED" }));
  process.exit(0);
}

process.stderr.write(`fake gh: unsupported command ${JSON.stringify(argv)}\n`);
process.exit(64);
