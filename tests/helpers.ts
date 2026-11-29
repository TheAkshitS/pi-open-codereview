/**
 * Test-only ExecHost backed by node:child_process. Mirrors pi.exec's shape:
 * resolves with { stdout, stderr, code, killed } and rejects on spawn errors
 * such as ENOENT, exactly like the real host.
 */

import { execFile } from "node:child_process";
import type { ExecHost } from "../src/types.ts";

export const nodeHost: ExecHost = {
  exec(command, args, options) {
    return new Promise((resolve, reject) => {
      const child = execFile(
        command,
        [...args],
        {
          cwd: options?.cwd,
          timeout: options?.timeout,
          maxBuffer: options?.maxBuffer ?? 32 * 1024 * 1024,
          signal: options?.signal,
          encoding: "utf8",
        },
        (error, stdout, stderr) => {
          if (error !== null) {
            const code = typeof error.code === "number" ? error.code : (error as NodeJS.ErrnoException).code;
            if (typeof code === "string") {
              reject(new Error(`spawn ${command} ${code}`));
              return;
            }
            resolve({
              stdout: stdout ?? "",
              stderr: stderr ?? "",
              code: typeof code === "number" ? code : 1,
              killed: (error as { killed?: boolean }).killed === true,
            });
            return;
          }
          resolve({ stdout: stdout ?? "", stderr: stderr ?? "", code: 0, killed: false });
        },
      );
      child.on("error", reject);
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
