import { spawn } from "node:child_process";

import type { ExecResultLike } from "./types.ts";

export interface SpawnOptions {
  cwd?: string;
  signal?: AbortSignal;
  timeout?: number;
  maxBuffer?: number;
  /** Called once per complete stderr line while the process runs. */
  onStderrLine?: (line: string) => void;
}

export const DEFAULT_MAX_BUFFER = 64 * 1024 * 1024;

/** Time buffered output gets to drain after the child exits before the pipes are forced shut. */
const EXIT_DRAIN_GRACE_MS = 2_000;

function pick<T>(value: T | undefined, fallback: T): T {
  return value ?? fallback;
}

/**
 * `pi.exec` buffers everything until exit, so it cannot surface progress from a
 * multi-minute run. This runs the same command and streams stderr line-by-line
 * while collecting the same `ExecResultLike` shape.
 */
export function spawnCollect(
  command: string,
  args: readonly string[],
  options: SpawnOptions = {},
): Promise<ExecResultLike> {
  const limit = pick(options.maxBuffer, DEFAULT_MAX_BUFFER);
  return new Promise<ExecResultLike>((resolve, reject) => {
    const child = spawn(command, [...args], {
      stdio: ["ignore", "pipe", "pipe"],
      cwd: options.cwd,
      signal: options.signal,
    });

    let pending = "";
    let killed = false;
    let settled = false;
    let grace: ReturnType<typeof setTimeout> | undefined;

    const timer =
      options.timeout === undefined
        ? undefined
        : setTimeout(() => {
            killed = true;
            child.kill("SIGKILL");
          }, options.timeout);

    const finish = (): void => {
      if (timer !== undefined) clearTimeout(timer);
      if (grace !== undefined) clearTimeout(grace);
    };

    /**
     * One capped output buffer. Chunks are joined once at the end instead of
     * re-copying the whole buffer per chunk, `maxBuffer` counts bytes like
     * `exec` does, and each stream keeps its own truncation flag so a huge
     * stdout cannot silently discard stderr.
     */
    const capStream = () => {
      const parts: string[] = [];
      let size = 0;
      let cut = false;
      return {
        push: (chunk: string): void => {
          if (cut) return;
          const bytes = Buffer.byteLength(chunk);
          if (size + bytes <= limit) {
            parts.push(chunk);
            size += bytes;
            return;
          }
          // A cut inside a multi-byte character leaves U+FFFD; drop it instead of corrupting the tail.
          parts.push(
            Buffer.from(chunk)
              .subarray(0, Math.max(0, limit - size))
              .toString("utf8")
              .replace(/\uFFFD$/u, ""),
          );
          cut = true;
          killed = true;
          child.kill("SIGKILL");
        },
        text: (): string => parts.join(""),
        truncated: (): boolean => cut,
      };
    };

    const stdout = capStream();
    const stderr = capStream();

    /** A throwing renderer must not escape into the stream handler and crash the host. */
    const emitLine = (line: string): void => {
      try {
        options.onStderrLine?.(line);
      } catch {
        // Progress rendering is cosmetic; the run itself must still settle.
      }
    };

    const settle = (code: number | null): void => {
      if (settled) return;
      settled = true;
      finish();
      if (pending.length > 0) {
        emitLine(pending.replace(/\r$/, ""));
        pending = "";
      }
      resolve({
        stdout: stdout.text(),
        stderr: stderr.text(),
        code,
        killed,
        truncated: stdout.truncated() || stderr.truncated(),
      });
    };

    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      stdout.push(chunk);
    });
    child.stderr?.on("data", (chunk: string) => {
      stderr.push(chunk);
      if (options.onStderrLine === undefined) return;
      pending += chunk;
      const lines = pending.split(/\r?\n/);
      pending = lines.pop() ?? "";
      for (const line of lines) emitLine(line);
    });

    child.on("error", (error: Error) => {
      if (settled) return;
      settled = true;
      finish();
      reject(error);
    });
    child.on("exit", () => {
      // Grandchildren can inherit the pipes and keep them open after the child
      // is gone (timeout, buffer cap, abort), which stalls `close` and leaves
      // this promise pending forever. Let buffered output drain, then settle
      // here instead of waiting on `close` forever.
      grace = setTimeout(() => {
        child.stdout?.destroy();
        child.stderr?.destroy();
        settle(child.exitCode);
      }, EXIT_DRAIN_GRACE_MS);
      grace.unref();
    });
    child.on("close", (code: number | null) => settle(code));
  });
}
