/**
 * Viewer start/stop at the process boundary.
 *
 * `tests/fake-ocr.js` serves a real loopback HTTP server for the `viewer`
 * scenario, so `launchViewer` exercises the real spawn, URL scrape, record
 * write, reuse check and lock handling without an installed `ocr`.
 */

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import { launchViewer, stopViewer } from "../src/modes.ts";
import { readFakeOcrArgvLog, useFakeOcr } from "./helpers.ts";

/** Mirrors the private layout in `src/modes.ts`: tmpdir keyed by sha1(addr). */
const VIEWER_DIR = join(tmpdir(), "pi-ocr-viewer");

function stateKey(addr: string): string {
  return createHash("sha1").update(addr).digest("hex").slice(0, 16);
}

function statePath(addr: string): string {
  return join(VIEWER_DIR, `${stateKey(addr)}.json`);
}

function lockPath(addr: string): string {
  return join(VIEWER_DIR, `${stateKey(addr)}.lock`);
}

interface ViewerRecordOnDisk {
  pid: number;
  addr: string;
  url?: string;
  logFile?: string;
  startedAt: number;
}

async function readRecord(addr: string): Promise<ViewerRecordOnDisk | undefined> {
  const text = await readFile(statePath(addr), "utf8").catch(() => undefined);
  if (text === undefined) return undefined;
  return JSON.parse(text) as ViewerRecordOnDisk;
}

function processAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Reserve a free loopback port, then release it for the fake viewer to bind. */
async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
  });
  return port;
}

const addrs: string[] = [];

/** Unique addr per test so state files and locks cannot collide across tests. */
async function newAddr(): Promise<string> {
  const addr = `127.0.0.1:${String(await freePort())}`;
  addrs.push(addr);
  return addr;
}

/** A pid that certainly no longer exists (wait for a short-lived child). */
async function deadPid(): Promise<number> {
  const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
  const pid = child.pid;
  if (pid === undefined) throw new Error("failed to spawn a short-lived child");
  await new Promise<void>((resolve) => {
    child.once("exit", () => resolve());
  });
  return pid;
}

async function writeRecord(addr: string, record: Omit<ViewerRecordOnDisk, "addr">): Promise<void> {
  await mkdir(VIEWER_DIR, { recursive: true, mode: 0o700 });
  await writeFile(statePath(addr), JSON.stringify({ ...record, addr }), {
    encoding: "utf8",
    mode: 0o600,
  });
}

async function writeLock(addr: string, pid: number): Promise<void> {
  await mkdir(VIEWER_DIR, { recursive: true, mode: 0o700 });
  await writeFile(lockPath(addr), JSON.stringify({ pid, at: Date.now() }), {
    encoding: "utf8",
    mode: 0o600,
  });
}

let restoreEnv: (() => void) | undefined;
let argvDir = "";
let argvLog = "";

beforeAll(async () => {
  argvDir = await mkdtemp(join(tmpdir(), "ocr-viewer-argv-"));
  argvLog = join(argvDir, "argv.log");
  restoreEnv = useFakeOcr("viewer", argvLog);
});

afterAll(async () => {
  restoreEnv?.();
  await rm(argvDir, { recursive: true, force: true });
});

afterEach(async () => {
  for (const addr of addrs.splice(0)) {
    await stopViewer({ addr }).catch(() => undefined);
    await rm(statePath(addr), { force: true }).catch(() => undefined);
    await rm(lockPath(addr), { force: true }).catch(() => undefined);
  }
});

describe("viewer start path", () => {
  it("serializes concurrent starts into exactly one viewer", async () => {
    const addr = await newAddr();
    const results = await Promise.all([
      launchViewer({ cwd: process.cwd(), addr }),
      launchViewer({ cwd: process.cwd(), addr }),
    ]);

    expect(results.map((result) => result.reused).sort()).toEqual([false, true]);
    const spawned = results.find((result) => !result.reused);
    const reused = results.find((result) => result.reused);
    expect(spawned?.pid).toBeDefined();
    expect(reused?.pid).toBe(spawned?.pid);
    expect(processAlive(spawned?.pid ?? -1)).toBe(true);

    const record = await readRecord(addr);
    expect(record?.pid).toBe(spawned?.pid);
    expect(record?.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/u);

    // The lock, not just the record check, prevented a second spawn.
    const viewerSpawns = (await readFakeOcrArgvLog(argvLog)).filter(
      (invocation) => invocation.argv[0] === "viewer" && invocation.argv.includes(addr),
    );
    expect(viewerSpawns).toHaveLength(1);

    const stopped = await stopViewer({ addr });
    expect(stopped).toMatchObject({ stopped: true, pid: spawned?.pid });
    expect(processAlive(spawned?.pid ?? -1)).toBe(false);
  });

  it("starts past a lock left by a dead process", async () => {
    const addr = await newAddr();
    await writeLock(addr, await deadPid());

    const startedAt = Date.now();
    const viewer = await launchViewer({ cwd: process.cwd(), addr });
    const elapsed = Date.now() - startedAt;

    expect(viewer.reused).toBe(false);
    expect(viewer.pid).toBeDefined();
    expect(processAlive(viewer.pid ?? -1)).toBe(true);
    expect(elapsed).toBeLessThan(3_000);
    expect(existsSync(lockPath(addr))).toBe(false);
  });

  it("lets only one of two waiters take over a stale lock", async () => {
    const addr = await newAddr();
    await writeLock(addr, await deadPid());

    const results = await Promise.all([
      launchViewer({ cwd: process.cwd(), addr }),
      launchViewer({ cwd: process.cwd(), addr }),
    ]);
    const pids = new Set(results.map((result) => result.pid));
    expect(pids.size).toBe(1);
    const viewerSpawns = (await readFakeOcrArgvLog(argvLog)).filter(
      (invocation) => invocation.argv[0] === "viewer" && invocation.argv.includes(addr),
    );
    expect(viewerSpawns).toHaveLength(1);
  });

  it("reuses a viewer bound to an explicitly configured non-loopback address", async () => {
    const port = await freePort();
    const addr = `0.0.0.0:${String(port)}`;
    addrs.push(addr);

    const first = await launchViewer({ cwd: process.cwd(), addr });
    expect(first.reused).toBe(false);
    const second = await launchViewer({ cwd: process.cwd(), addr });
    expect(second.reused).toBe(true);
    expect(second.pid).toBe(first.pid);
  });

  it("waits for a live lock and proceeds once it is released", async () => {
    const addr = await newAddr();
    await writeLock(addr, process.pid);

    let settled = false;
    const pending = launchViewer({ cwd: process.cwd(), addr });
    void pending.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );

    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(settled).toBe(false);
    expect(existsSync(statePath(addr))).toBe(false);

    await rm(lockPath(addr), { force: true });
    const viewer = await pending;
    expect(viewer.reused).toBe(false);
    expect(processAlive(viewer.pid ?? -1)).toBe(true);
  });

  it("rejects with kind timeout when a live lock is never released", async () => {
    const addr = await newAddr();
    await writeLock(addr, process.pid);

    // Drive the real 15s ceiling with fake timers so the suite stays fast. Only
    // timers and Date are faked; fs callbacks still run on the real event loop.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      const pending = launchViewer({ cwd: process.cwd(), addr });
      let settled = false;
      void pending.then(
        () => {
          settled = true;
        },
        () => {
          settled = true;
        },
      );
      for (let i = 0; i < 300 && !settled; i += 1) {
        await new Promise((resolve) => setImmediate(resolve));
        await vi.advanceTimersByTimeAsync(100);
      }
      await expect(pending).rejects.toMatchObject({ kind: "timeout" });
    } finally {
      vi.useRealTimers();
    }

    expect(existsSync(statePath(addr))).toBe(false);
  });
});

describe("viewer records and pids", () => {
  it("does not signal a pid that is not a tracked viewer", async () => {
    const addr = await newAddr();
    await writeRecord(addr, {
      pid: process.pid,
      url: `http://${addr}`,
      startedAt: Date.now(),
    });

    const result = await stopViewer({ addr });

    expect(result.stopped).toBe(false);
    expect(result.pid).toBe(process.pid);
    expect(processAlive(process.pid)).toBe(true);
  });

  it("does not adopt a record whose url is not loopback", async () => {
    const addr = await newAddr();
    await writeRecord(addr, {
      pid: process.pid,
      url: "http://example.com:9999/viewer",
      startedAt: Date.now(),
    });

    const viewer = await launchViewer({ cwd: process.cwd(), addr });

    expect(viewer.reused).toBe(false);
    expect(viewer.pid).not.toBe(process.pid);
    expect(processAlive(process.pid)).toBe(true);
    expect(processAlive(viewer.pid ?? -1)).toBe(true);
    // The planted URL is dropped, never advertised.
    expect(viewer.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/u);
    expect((await readRecord(addr))?.pid).toBe(viewer.pid);
  });

  it("reaps and replaces a record whose pid is dead", async () => {
    const addr = await newAddr();
    const dead = await deadPid();
    await writeRecord(addr, {
      pid: dead,
      url: `http://${addr}`,
      startedAt: Date.now(),
    });

    const viewer = await launchViewer({ cwd: process.cwd(), addr });

    expect(viewer.reused).toBe(false);
    expect(viewer.pid).not.toBe(dead);
    expect(processAlive(viewer.pid ?? -1)).toBe(true);
    expect((await readRecord(addr))?.pid).toBe(viewer.pid);
  });
});
