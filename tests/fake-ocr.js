#!/usr/bin/env node
/**
 * Process-boundary fake for the `ocr` binary.
 *
 * Tests point OCR_BIN at this script, so the real `src/cli.ts` argv builder and
 * `--output` JSON reader run unchanged without a network, an LLM or an installed
 * ocr. Every invocation appends its argv to FAKE_OCR_ARGV_LOG (when set).
 *
 * FAKE_OCR_SCENARIO forces one payload for every command:
 *   review | scan | preview | delegate-preview | delegate-rules |
 *   review-1.15 | malformed | fail | viewer
 * The default ("auto") dispatches on the command line instead.
 *
 * The `viewer` scenario (also selected by `ocr viewer`) starts a real loopback
 * HTTP server on `--addr`, prints its URL and stays up until SIGTERM/SIGINT, so
 * `launchViewer` can scrape the URL and reuse a live viewer across calls.
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const fixturesDir = fileURLToPath(new URL("./fixtures/", import.meta.url));
const argv = process.argv.slice(2);
const scenario = process.env.FAKE_OCR_SCENARIO ?? "auto";

const argvLog = process.env.FAKE_OCR_ARGV_LOG;
if (argvLog !== undefined && argvLog.length > 0) {
  mkdirSync(dirname(argvLog), { recursive: true });
  appendFileSync(argvLog, `${JSON.stringify({ argv, cwd: process.cwd() })}\n`, "utf8");
}

function fixture(name) {
  return readFileSync(join(fixturesDir, name), "utf8");
}

/** Write raw text to `--output <path>` when present; stdout otherwise. */
function emitBody(body) {
  const index = argv.indexOf("--output");
  const output = index >= 0 ? argv[index + 1] : undefined;
  if (output !== undefined && output.length > 0) {
    writeFileSync(output, body, "utf8");
  } else {
    process.stdout.write(body);
  }
}

/** Write a named fixture payload to `--output <path>` when present; stdout otherwise. */
function emit(name) {
  emitBody(fixture(name));
}

/** Read next round payload from FAKE_OCR_SEQUENCE_DIR (round-1.json, round-2.json, ...). */
function nextSequenceBody() {
  const dir = process.env.FAKE_OCR_SEQUENCE_DIR;
  if (dir === undefined || dir.length === 0) return undefined;
  const counterFile = join(dir, "counter.txt");
  const current = existsSync(counterFile)
    ? Number.parseInt(readFileSync(counterFile, "utf8").trim(), 10) || 0
    : 0;
  const next = current + 1;
  writeFileSync(counterFile, `${String(next)}\n`, "utf8");
  const candidate = join(dir, `round-${String(next)}.json`);
  if (existsSync(candidate)) return readFileSync(candidate, "utf8");
  const fallback = join(dir, `round-${String(current)}.json`);
  if (current > 0 && existsSync(fallback)) return readFileSync(fallback, "utf8");
  return undefined;
}

/** Optionally emit ANSI-styled [ocr] progress lines and hold before completing. */
async function maybeStreamAndHold() {
  if (process.env.FAKE_OCR_STREAM_PROGRESS === "1") {
    process.stderr.write("\x1b[36m[ocr] Loading repository context\x1b[0m\n");
    process.stderr.write("\x1b[33m[ocr] Reviewing auth.js (1/2)\x1b[0m\n");
  }
  const holdRaw = process.env.FAKE_OCR_HOLD_MS;
  const holdMs = holdRaw !== undefined ? Number.parseInt(holdRaw, 10) : 0;
  if (Number.isInteger(holdMs) && holdMs > 0) {
    await new Promise((resolve) => setTimeout(resolve, holdMs));
  }
}

function fail(message, code = 2) {
  process.stderr.write(message.endsWith("\n") ? message : `${message}\n`);
  process.exit(code);
}

/** `--addr <host:port>`; port 0 lets the OS pick one. */
function viewerTarget() {
  const index = argv.indexOf("--addr");
  const addr = index >= 0 && argv[index + 1] !== undefined ? argv[index + 1] : "localhost:5483";
  const split = addr.lastIndexOf(":");
  const host = split > 0 ? addr.slice(0, split) : "localhost";
  const port = Number(addr.slice(split + 1));
  if (!Number.isInteger(port) || port < 0 || port > 65_535) {
    fail(`fake ocr: invalid viewer address ${JSON.stringify(addr)}`, 64);
  }
  return { host, port };
}

/** Serve loopback traffic, print the bound URL, and live until signalled. */
async function runViewer() {
  const { host, port } = viewerTarget();
  const server = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/plain" });
    response.end("fake ocr viewer\n");
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, resolve);
  });
  const bound = server.address();
  const boundPort = typeof bound === "object" && bound !== null ? bound.port : port;
  process.stdout.write(`OCR viewer listening at http://${host}:${boundPort}\n`);
  const stop = () => {
    server.close();
    process.exit(0);
  };
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
}

const SCENARIO_FIXTURES = new Map([
  ["review", "review-1.14.json"],
  ["scan", "scan-1.14.json"],
  ["preview", "preview-1.14.json"],
  ["delegate-preview", "delegate-preview-1.14.json"],
  ["delegate-rules", "delegate-rules-1.14.json"],
  ["review-1.15", "review-1.15.json"],
  ["malformed", "malformed.json.txt"],
]);

if (scenario !== "auto") {
  if (scenario === "fail") {
    fail(
      [
        "fake ocr: deliberate failure",
        "Session: 123e4567-e89b-12d3-a456-426614174000 (retry with: --resume 123e4567-e89b-12d3-a456-426614174000)",
      ].join("\n"),
    );
  }
  if (scenario === "viewer") {
    await runViewer();
    await new Promise(() => {});
  }
  const selected = SCENARIO_FIXTURES.get(scenario);
  if (selected === undefined) {
    fail(`fake ocr: unknown FAKE_OCR_SCENARIO "${scenario}"`, 64);
  }
  emit(selected);
  process.exit(0);
}

const [command, subcommand] = argv;

const VALUE_FLAGS = new Set([
  "--from",
  "--to",
  "--commit",
  "-b",
  "--background",
  "-B",
  "--background-file",
  "--repo",
  "--exclude",
  "--rule",
  "--max-git-procs",
  "--format",
  "-f",
  "--output",
  "--audience",
  "--addr",
  "--path",
  "--batch",
  "--concurrency",
  "--timeout",
  "--model",
  "--provider",
  "--resume",
  "--effort",
  "--max-tokens",
  "--max-tokens-budget",
  "--max-tools",
]);

/** Fail on an unknown flag instead of silently ignoring it (as the real CLI does). */
function checkFlags(commandName, allowed) {
  let positional = false;
  for (let index = 0; index < argv.length; index++) {
    const token = argv[index];
    if (token === "--") {
      positional = true;
      continue;
    }
    if (positional || !token.startsWith("-")) continue;
    if (allowed.has(token)) {
      if (VALUE_FLAGS.has(token)) index += 1;
      continue;
    }
    fail(`fake ocr: unknown flag ${token} for ${commandName}`, 1);
  }
}

const REVIEW_FLAGS = new Set([
  "--format",
  "--audience",
  "--output",
  "--from",
  "--to",
  "--commit",
  "--background",
  "-b",
  "--background-file",
  "-B",
  "--repo",
  "--exclude",
  "--rule",
  "--max-git-procs",
  "--concurrency",
  "--timeout",
  "--model",
  "--provider",
  "--resume",
  "--effort",
  "--max-tokens",
  "--max-tokens-budget",
  "--max-tools",
  "--no-filter",
  "--analysis",
  "--preview",
  "-p",
]);

const SCAN_FLAGS = new Set([
  "--format",
  "--audience",
  "--output",
  "--repo",
  "--background",
  "-b",
  "--background-file",
  "-B",
  "--exclude",
  "--rule",
  "--max-git-procs",
  "--concurrency",
  "--timeout",
  "--model",
  "--provider",
  "--resume",
  "--path",
  "--batch",
  "--no-plan",
  "--no-dedup",
  "--no-summary",
  "--max-tokens",
  "--max-tokens-budget",
  "--max-tools",
  "--preview",
  "-p",
]);

const DELEGATE_FLAGS = new Set([
  "--from",
  "--to",
  "--commit",
  "--background",
  "-b",
  "--background-file",
  "-B",
  "--repo",
  "--exclude",
  "--rule",
  "--max-git-procs",
  "--format",
  "-f",
  "--",
]);

if (command === "--version" || command === "-v") {
  const version = process.env.FAKE_OCR_VERSION ?? "1.14.4";
  process.stdout.write(`ocr version ${version}\n`);
  process.exit(0);
}

switch (command) {
  case "review": {
    checkFlags("review", REVIEW_FLAGS);
    if (argv.includes("--preview")) {
      emit("preview-1.14.json");
    } else {
      await maybeStreamAndHold();
      const seq = nextSequenceBody();
      if (seq !== undefined) emitBody(seq);
      else emit("review-1.14.json");
    }
    break;
  }
  case "scan": {
    checkFlags("scan", SCAN_FLAGS);
    if (argv.includes("--preview")) {
      emit("preview-1.14.json");
    } else {
      await maybeStreamAndHold();
      const seq = nextSequenceBody();
      if (seq !== undefined) emitBody(seq);
      else emit("scan-1.14.json");
    }
    break;
  }
  case "delegate":
    checkFlags("delegate", DELEGATE_FLAGS);
    if (subcommand === "preview") emit("delegate-preview-1.14.json");
    else if (subcommand === "rule") emit("delegate-rules-1.14.json");
    else fail(`fake ocr: unsupported delegate subcommand ${String(subcommand)}`, 64);
    break;
  case "rules":
    if (subcommand === "check") {
      const path = argv[2] ?? "unknown";
      process.stdout.write(
        `File: ${path}\nRule:\n#### Project Rules\n- Fake rule for ${path}: keep auth checks constant-time.\n`,
      );
    } else {
      fail(`fake ocr: unsupported rules subcommand ${String(subcommand)}`, 64);
    }
    break;
  case "auth":
    if (subcommand === "status") {
      process.stdout.write("Authenticated: yes (provider: openai)\n");
    } else if (subcommand === "providers") {
      process.stdout.write("openai\nanthropic\n");
    } else if (subcommand === "models") {
      process.stdout.write("gpt-5\nclaude-sonnet\n");
    } else {
      fail(`fake ocr: unsupported auth subcommand ${String(subcommand)}`, 64);
    }
    break;
  case "llm":
    process.stdout.write("ok\n");
    break;
  case "config":
    process.stdout.write("ok\n");
    break;
  case "session": {
    const sessionFile = process.env.FAKE_OCR_SESSION_FILE;
    if (sessionFile !== undefined && sessionFile.length > 0 && existsSync(sessionFile)) {
      process.stdout.write(readFileSync(sessionFile, "utf8"));
    } else {
      process.stdout.write("[]\n");
    }
    break;
  }
  case "viewer":
    await runViewer();
    await new Promise(() => {});
    break;
  default:
    fail(`fake ocr: unsupported command ${JSON.stringify(argv)}`, 64);
}
