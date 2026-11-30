/**
 * Test-only ExecHost backed by node:child_process. Mirrors pi.exec's shape:
 * resolves with { stdout, stderr, code, killed } and rejects on spawn errors
 * such as ENOENT, exactly like the real host.
 */

import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_MAX_BUFFER } from "../src/spawn.ts";
import type { ExecHost } from "../src/types.ts";

/** Committed process-boundary fake used through OCR_BIN. */
export const FAKE_OCR_BIN = fileURLToPath(new URL("./fake-ocr.js", import.meta.url));

/** Committed process-boundary fake used for `gh` on PATH. */
export const FAKE_GH_BIN = fileURLToPath(new URL("./fake-gh.js", import.meta.url));

const FIXTURES_DIR = new URL("./fixtures/", import.meta.url);

export function fixturePath(name: string): string {
  return fileURLToPath(new URL(name, FIXTURES_DIR));
}

export async function readFixture(name: string): Promise<unknown> {
  return JSON.parse(await readFile(fixturePath(name), "utf8")) as unknown;
}

export interface FakeOcrInvocation {
  argv: string[];
  cwd: string;
}

export async function readFakeOcrArgvLog(path: string): Promise<FakeOcrInvocation[]> {
  const text = await readFile(path, "utf8").catch(() => "");
  return text
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as FakeOcrInvocation);
}

function setEnv(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

export interface FakeOcrExtraEnv {
  sequenceDir?: string;
  streamProgress?: boolean;
  holdMs?: number;
  sessionFile?: string;
  version?: string;
}

/**
 * Point OCR_BIN at the fake and select a scenario. Restores every variable it
 * touched, so a later suite in the same file can use the real binary again.
 */
export function useFakeOcr(
  scenario = "auto",
  argvLog?: string,
  extra?: FakeOcrExtraEnv,
): () => void {
  const previous = {
    bin: process.env.OCR_BIN,
    scenario: process.env.FAKE_OCR_SCENARIO,
    argvLog: process.env.FAKE_OCR_ARGV_LOG,
    sequenceDir: process.env.FAKE_OCR_SEQUENCE_DIR,
    streamProgress: process.env.FAKE_OCR_STREAM_PROGRESS,
    holdMs: process.env.FAKE_OCR_HOLD_MS,
    sessionFile: process.env.FAKE_OCR_SESSION_FILE,
    version: process.env.FAKE_OCR_VERSION,
  };
  process.env.OCR_BIN = FAKE_OCR_BIN;
  process.env.FAKE_OCR_SCENARIO = scenario;
  setEnv("FAKE_OCR_ARGV_LOG", argvLog);
  setEnv("FAKE_OCR_SEQUENCE_DIR", extra?.sequenceDir);
  setEnv("FAKE_OCR_STREAM_PROGRESS", extra?.streamProgress === true ? "1" : undefined);
  setEnv("FAKE_OCR_HOLD_MS", extra?.holdMs !== undefined ? String(extra.holdMs) : undefined);
  setEnv("FAKE_OCR_SESSION_FILE", extra?.sessionFile);
  setEnv("FAKE_OCR_VERSION", extra?.version);
  return () => {
    setEnv("OCR_BIN", previous.bin);
    setEnv("FAKE_OCR_SCENARIO", previous.scenario);
    setEnv("FAKE_OCR_ARGV_LOG", previous.argvLog);
    setEnv("FAKE_OCR_SEQUENCE_DIR", previous.sequenceDir);
    setEnv("FAKE_OCR_STREAM_PROGRESS", previous.streamProgress);
    setEnv("FAKE_OCR_HOLD_MS", previous.holdMs);
    setEnv("FAKE_OCR_SESSION_FILE", previous.sessionFile);
    setEnv("FAKE_OCR_VERSION", previous.version);
  };
}

export interface FakeGhInvocation {
  argv: string[];
  cwd: string;
  payload?: Record<string, unknown>;
}

export async function readFakeGhArgvLog(path: string): Promise<FakeGhInvocation[]> {
  const text = await readFile(path, "utf8").catch(() => "");
  return text
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as FakeGhInvocation);
}

/**
 * Put a temp bin dir containing a `gh` symlink to `tests/fake-gh.js` at the
 * front of PATH and configure its post mode. Restores PATH and removes the dir.
 */
export function useFakeGh(options: {
  argvLog?: string;
  postMode?: "ok" | "422-then-ok" | "network-error";
  stateDir?: string;
}): () => void {
  const binDir = mkdtempSync(join(tmpdir(), "ocr-fake-gh-bin-"));
  symlinkSync(FAKE_GH_BIN, join(binDir, "gh"));
  const previous = {
    path: process.env.PATH,
    argvLog: process.env.FAKE_GH_ARGV_LOG,
    postMode: process.env.FAKE_GH_POST_MODE,
    stateDir: process.env.FAKE_GH_STATE_DIR,
  };
  process.env.PATH = `${binDir}${delimiter}${previous.path ?? ""}`;
  setEnv("FAKE_GH_ARGV_LOG", options.argvLog);
  setEnv("FAKE_GH_POST_MODE", options.postMode ?? "ok");
  setEnv("FAKE_GH_STATE_DIR", options.stateDir);
  return () => {
    setEnv("PATH", previous.path);
    setEnv("FAKE_GH_ARGV_LOG", previous.argvLog);
    setEnv("FAKE_GH_POST_MODE", previous.postMode);
    setEnv("FAKE_GH_STATE_DIR", previous.stateDir);
    rmSync(binDir, { recursive: true, force: true });
  };
}

export const nodeHost: ExecHost = {
  exec(command, args, options) {
    return new Promise((resolve, reject) => {
      execFile(
        command,
        [...args],
        {
          cwd: options?.cwd,
          timeout: options?.timeout,
          maxBuffer: options?.maxBuffer ?? DEFAULT_MAX_BUFFER,
          signal: options?.signal,
          encoding: "utf8",
        },
        (error, stdout, stderr) => {
          if (error !== null) {
            const code =
              typeof error.code === "number" ? error.code : (error as NodeJS.ErrnoException).code;
            if (code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
              // The real host caps the buffer and resolves instead of failing.
              resolve({
                stdout: stdout ?? "",
                stderr: stderr ?? "",
                code: 0,
                killed: false,
                truncated: true,
              });
              return;
            }
            if (typeof code === "string") {
              reject(new Error(`spawn ${command} ${code}`));
              return;
            }
            resolve({
              stdout: stdout ?? "",
              stderr: stderr ?? "",
              code: typeof code === "number" ? code : null,
              killed: (error as { killed?: boolean }).killed === true,
            });
            return;
          }
          resolve({ stdout: stdout ?? "", stderr: stderr ?? "", code: 0, killed: false });
        },
      );
    });
  },
};

export function hostReturning(result: {
  stdout?: string;
  stderr?: string;
  code?: number;
  killed?: boolean;
  truncated?: boolean;
}): ExecHost {
  return {
    async exec() {
      return {
        stdout: result.stdout ?? "",
        stderr: result.stderr ?? "",
        code: result.code ?? 0,
        killed: result.killed ?? false,
        truncated: result.truncated ?? false,
      };
    },
  };
}

export function hostThrowing(message: string): ExecHost {
  return {
    async exec() {
      throw new Error(message);
    },
  };
}
