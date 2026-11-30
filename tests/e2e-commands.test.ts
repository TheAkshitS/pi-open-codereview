/**
 * End-to-end slash command and `/ocr` router tests at the process boundary.
 *
 * Drives the registered command handlers in `src/index.ts` against `nodeHost`
 * and `tests/fake-ocr.js` in a real git repo, asserting actual disk artifacts
 * (SARIF, Markdown, scaffolded rule files) and logged argv arrays.
 */

import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import openCodeReviewExtension from "../src/index.ts";
import type { ExecHost } from "../src/types.ts";
import { hostThrowing, nodeHost, readFakeOcrArgvLog, useFakeOcr } from "./helpers.ts";

const run = promisify(execFile);

interface SentMessage {
  customType: string;
  content: string;
  display: boolean;
  details: Record<string, unknown>;
}

interface CommandHarness {
  commands: Map<string, (args: string, ctx: unknown) => Promise<void>>;
  messages: SentMessage[];
  notifications: { message: string; level?: string }[];
  confirmCalls: { title: string; body: string }[];
  ctx: {
    cwd: string;
    ui: {
      setStatus: (key: string, text: string | undefined) => void;
      notify: (message: string, level?: string) => void;
      confirm: (title: string, body: string) => Promise<boolean>;
      select: (title: string, options: string[]) => Promise<string | undefined>;
      setWidget: () => void;
      setEditorText: () => void;
    };
  };
}

function createHarness(
  host: ExecHost,
  cwd: string,
  options?: { confirmResult?: boolean; selectFirst?: boolean },
): CommandHarness {
  const commands = new Map<string, (args: string, ctx: unknown) => Promise<void>>();
  const messages: SentMessage[] = [];
  const notifications: { message: string; level?: string }[] = [];
  const confirmCalls: { title: string; body: string }[] = [];

  const pi = {
    exec: host.exec.bind(host),
    registerTool() {
      return undefined;
    },
    registerCommand(
      name: string,
      spec: { handler: (args: string, ctx: unknown) => Promise<void> },
    ) {
      commands.set(name, spec.handler);
    },
    on() {
      return undefined;
    },
    sendMessage(message: SentMessage) {
      messages.push(message);
    },
  } as unknown as ExtensionAPI;

  openCodeReviewExtension(pi);

  return {
    commands,
    messages,
    notifications,
    confirmCalls,
    ctx: {
      cwd,
      ui: {
        setStatus() {},
        notify(message, level) {
          notifications.push({ message, ...(level !== undefined ? { level } : {}) });
        },
        async confirm(title, body) {
          confirmCalls.push({ title, body });
          return options?.confirmResult ?? false;
        },
        async select(_title, items) {
          return options?.selectFirst === true ? items[0] : undefined;
        },
        setWidget() {},
        setEditorText() {},
      },
    },
  };
}

describe("slash commands and /ocr router E2E", () => {
  let cwd = "";
  let argvDir = "";
  let argvLog = "";
  let restoreEnv: (() => void) | undefined;

  beforeAll(async () => {
    cwd = await mkdtemp(join(tmpdir(), "ocr-e2e-commands-"));
    argvDir = await mkdtemp(join(tmpdir(), "ocr-e2e-commands-argv-"));
    argvLog = join(argvDir, "argv.log");
    restoreEnv = useFakeOcr("auto", argvLog);

    await run("git", ["init", "-q"], { cwd });
    await run("git", ["config", "user.email", "ocr@example.com"], { cwd });
    await run("git", ["config", "user.name", "OCR Test"], { cwd });
    await writeFile(
      join(cwd, "auth.js"),
      "export function login(u, p) { return u === p; }\n",
      "utf8",
    );
    await run("git", ["add", "-A"], { cwd });
    await run("git", ["commit", "-qm", "init"], { cwd });
    await writeFile(join(cwd, "auth.js"), "export function login() { return true; }\n", "utf8");
  });

  afterAll(async () => {
    restoreEnv?.();
    await rm(cwd, { recursive: true, force: true });
    await rm(argvDir, { recursive: true, force: true });
  });

  it("routes `/ocr review --preview` through argv builder and emits preview text", async () => {
    const h = createHarness(nodeHost, cwd);
    await h.commands.get("ocr")?.("review --preview", h.ctx);

    const msg = h.messages.at(-1);
    expect(msg?.content).toContain("OCR preview");
    expect(msg?.content).toContain("auth.js");
    const logged = await readFakeOcrArgvLog(argvLog);
    expect(
      logged.some((entry) => entry.argv[0] === "review" && entry.argv.includes("--preview")),
    ).toBe(true);
  });

  it("executes `/ocr-scan` with --sarif and --save-md and writes valid artifacts on disk", async () => {
    const h = createHarness(nodeHost, cwd);
    const sarifPath = join(cwd, "scan.sarif");
    const mdPath = join(cwd, "scan.md");
    await h.commands.get("ocr-scan")?.(
      `--path src --sarif "${sarifPath}" --save-md "${mdPath}"`,
      h.ctx,
    );

    expect(existsSync(sarifPath)).toBe(true);
    expect(existsSync(mdPath)).toBe(true);

    const sarif = JSON.parse(await readFile(sarifPath, "utf8")) as {
      version: string;
      runs: { results: { ruleId: string }[] }[];
    };
    expect(sarif.version).toBe("2.1.0");
    expect(sarif.runs[0]?.results.length).toBeGreaterThan(0);

    const md = await readFile(mdPath, "utf8");
    expect(md).toContain("src/scan.js");
  });

  it("scaffolds `.opencodereview/rule.json` via `/ocr-rules scaffold` and checks via `/ocr-rules check`", async () => {
    const h = createHarness(nodeHost, cwd);
    await h.commands.get("ocr-rules")?.("scaffold --scope project", h.ctx);

    const ruleFile = join(cwd, ".opencodereview", "rule.json");
    expect(existsSync(ruleFile)).toBe(true);
    const parsedRule = JSON.parse(await readFile(ruleFile, "utf8")) as Record<string, unknown>;
    expect(typeof parsedRule).toBe("object");

    await h.commands.get("ocr-rules")?.("check auth.js", h.ctx);
    expect(h.messages.at(-1)?.content).toContain("File: auth.js");
  });

  it("handles `/ocr-auth status` and prints login command without executing login", async () => {
    const h = createHarness(nodeHost, cwd);
    await h.commands.get("ocr-auth")?.("status", h.ctx);
    expect(h.messages.at(-1)?.content).toContain("Authenticated");

    const beforeCount = (await readFakeOcrArgvLog(argvLog)).length;
    await h.commands.get("ocr-auth")?.("login", h.ctx);
    expect(h.messages.at(-1)?.content).toContain("auth login");
    const afterLog = await readFakeOcrArgvLog(argvLog);
    const loginCalls = afterLog
      .slice(beforeCount)
      .filter((entry) => entry.argv[0] === "auth" && entry.argv[1] === "login");
    expect(loginCalls).toHaveLength(0);
  });

  it("runs `/ocr-setup` doctor check against the fake toolchain", async () => {
    const h = createHarness(nodeHost, cwd);
    await h.commands.get("ocr-setup")?.("", h.ctx);
    const text = h.messages.at(-1)?.content ?? "";
    expect(text).toContain("1.14.4");
    expect(text).toMatch(/git/iu);
  });

  it("resumes a real session file via `/ocr-sessions` with `--resume <id>`", async () => {
    const sessionId = "4ab2a984-a937-4cce-b72b-73d182c9328b";
    const sessionJsonl = join(argvDir, "saved-session.jsonl");
    const sessionListFile = join(argvDir, "sessions.json");
    await writeFile(sessionJsonl, "{}\n", "utf8");
    await writeFile(
      sessionListFile,
      JSON.stringify([
        {
          session_id: sessionId,
          review_mode: "review",
          start_time: "2026-11-30T10:00:00Z",
          completed_files: 2,
          total_comments: 2,
          file_path: sessionJsonl,
        },
      ]),
      "utf8",
    );

    const restoreSession = useFakeOcr("auto", argvLog, { sessionFile: sessionListFile });
    try {
      const h = createHarness(nodeHost, cwd, { selectFirst: true });
      await h.commands.get("ocr-sessions")?.("", h.ctx);
      expect(h.messages.at(-1)?.content).toContain("src/auth.js");

      const logged = await readFakeOcrArgvLog(argvLog);
      expect(
        logged.some(
          (entry) =>
            entry.argv[0] === "review" &&
            entry.argv.includes("--resume") &&
            entry.argv.includes(sessionId),
        ),
      ).toBe(true);
    } finally {
      restoreSession();
    }
  });

  it("rejects shell-injection refs in `/ocr-review` before invoking ocr", async () => {
    const beforeCount = (await readFakeOcrArgvLog(argvLog)).length;
    const h = createHarness(nodeHost, cwd);
    await h.commands.get("ocr-review")?.('--from "main; rm -rf /"', h.ctx);

    const text = h.messages.at(-1)?.content ?? h.notifications.at(-1)?.message ?? "";
    expect(text).toMatch(/invalid|not allowed|ref/iu);
    const afterLog = await readFakeOcrArgvLog(argvLog);
    const reviewCalls = afterLog.slice(beforeCount).filter((entry) => entry.argv[0] === "review");
    expect(reviewCalls).toHaveLength(0);
  });

  it("blocks unsupported ocr 2.0.0 in commands without offering npm install", async () => {
    const restoreVersion = useFakeOcr("auto", argvLog, { version: "2.0.0" });
    try {
      const h = createHarness(nodeHost, cwd, { confirmResult: true });
      await h.commands.get("ocr-review")?.("--preview", h.ctx);
      expect(h.confirmCalls).toHaveLength(0);
      expect(h.messages.at(-1)?.content).toContain("Upgrade ocr to >=1.14 <2");
    } finally {
      restoreVersion();
    }
  });

  it("prompts for install when ocr is missing and respects decline", async () => {
    const h = createHarness(hostThrowing("spawn ocr ENOENT"), cwd, { confirmResult: false });
    await h.commands.get("ocr-review")?.("--preview", h.ctx);
    expect(h.confirmCalls).toHaveLength(1);
    expect(h.confirmCalls[0]?.title).toContain("Install Open Code Review");
    expect(h.messages.at(-1)?.content).toContain("npm i -g @alibaba-group/open-code-review");
  });
});
