/**
 * `/ocr-setup`, `/ocr-auth` and the `/ocr` path-misroute hint.
 *
 * No real binaries, no network and no TTY: every command goes through a fake
 * ExecHost and every dialog through a stub `ctx.ui`.
 */

import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import openCodeReviewExtension, { looksLikePath } from "../src/index.ts";
import { authAction, doctorAction, doctorReport, type AuthAction } from "../src/actions.ts";
import { ocrBin } from "../src/cli.ts";
import type { ExecHost, ExecResultLike } from "../src/types.ts";
import { readFixture } from "./helpers.ts";

interface Call {
  command: string;
  args: string[];
}

interface HostOptions {
  ocrVersion?: string | null;
  gitVersion?: string | null;
  auth?: { stdout?: string; stderr?: string; code?: number };
  review?: unknown;
}

function ok(stdout = "", code = 0): ExecResultLike {
  return { stdout, stderr: "", code, killed: false };
}

/** Dispatching fake host: enough of the ocr + git surface for the doctor. */
function fakeHost(options: HostOptions = {}): { host: ExecHost; calls: Call[] } {
  const calls: Call[] = [];
  const ocrVersion =
    options.ocrVersion === undefined ? "open-code-review 1.14.4 darwin/arm64" : options.ocrVersion;
  const gitVersion = options.gitVersion === undefined ? "git version 2.45.0" : options.gitVersion;
  const auth = options.auth ?? { stdout: "Signed in as test@example.com\n" };
  const host: ExecHost = {
    async exec(command, args) {
      calls.push({ command, args: [...args] });
      if (command === "git") {
        if (gitVersion === null) throw new Error("spawn git ENOENT");
        return ok(gitVersion);
      }
      if (command !== ocrBin()) throw new Error(`unexpected command ${command}`);
      if (args[0] === "--version") {
        if (ocrVersion === null) throw new Error(`spawn ${ocrBin()} ENOENT`);
        return ok(ocrVersion);
      }
      if ((args[0] === "auth" && args[1] === "status") || args[0] === "llm") {
        return {
          stdout: auth.stdout ?? "",
          stderr: auth.stderr ?? "",
          code: auth.code ?? 0,
          killed: false,
        };
      }
      if (args[0] === "review") {
        return ok(JSON.stringify(options.review ?? {}));
      }
      throw new Error(`unexpected ocr args ${args.join(" ")}`);
    },
  };
  return { host, calls };
}

function fakeUi(selection?: string) {
  const statuses: string[] = [];
  const notifications: string[] = [];
  const selections: string[][] = [];
  const ui = {
    async select(_title: string, options: string[]) {
      selections.push(options);
      return selection === undefined ? options[0] : selection;
    },
    async confirm() {
      return false;
    },
    notify(message: string) {
      notifications.push(message);
    },
    setStatus(_key: string, text: string | undefined) {
      if (text !== undefined) statuses.push(text);
    },
    setWidget() {},
    setEditorText() {},
  };
  return { ui, statuses, notifications, selections };
}

const tmp = await mkdtemp(join(tmpdir(), "ocr-doctor-"));
const goodConfigPath = join(tmp, "config.json");
const goodRulePath = join(tmp, ".opencodereview", "rule.json");
const reviewFixture = await readFixture("review-1.14.json");

const configBody = `${JSON.stringify(
  {
    provider: "fixture-provider",
    model: "fixture-model",
    llm: { api_key: "sk-should-never-appear-123456" },
  },
  null,
  2,
)}\n`;

beforeAll(async () => {
  await writeFile(goodConfigPath, configBody, "utf8");
  await mkdir(join(tmp, ".opencodereview"), { recursive: true });
  await writeFile(goodRulePath, "{}\n", "utf8");
});

afterAll(async () => {
  await rm(tmp, { recursive: true, force: true });
});

function context(host: ExecHost, cwd = tmp) {
  return { host, cwd, ...fakeUi() };
}

describe("/ocr-setup doctor readiness", () => {
  it("reports every prerequisite as ready without writing config", async () => {
    const { host, calls } = fakeHost();
    const report = await doctorReport(context(host), { configPath: goodConfigPath });
    expect(report.ready).toBe(true);
    expect(report.ocr.supported).toBe(true);
    expect(report.git.supported).toBe(true);
    expect(report.auth.signedIn).toBe(true);
    expect(report.config).toMatchObject({
      exists: true,
      provider: "fixture-provider",
      model: "fixture-model",
    });

    const before = await readFile(goodConfigPath, "utf8");
    const action = await doctorAction(context(host), { configPath: goodConfigPath });
    expect(action.isError).toBe(false);
    expect(action.text).toContain("supported (>=1.14 <2)");
    expect(action.text).toContain(">=2.41");
    expect(action.text).toContain("signed in");
    expect(action.text).toContain("fixture-provider");
    expect(action.text).toContain("fixture-model");
    expect(action.text).not.toContain("sk-should-never-appear");
    expect(await readFile(goodConfigPath, "utf8")).toBe(before);
    expect(calls.some((call) => call.command === "npm")).toBe(false);
    expect(action.text.endsWith("Run `/ocr-review --preview`, then `/ocr-review`.")).toBe(true);
  });

  it("offers the exact install command when ocr is missing, without installing", async () => {
    const { host, calls } = fakeHost({ ocrVersion: null });
    const action = await doctorAction(context(host), { configPath: goodConfigPath });
    expect(action.details["ready"]).toBe(false);
    expect(action.text).toContain("npm i -g @alibaba-group/open-code-review");
    expect(calls.some((call) => call.command === "npm")).toBe(false);
    // Auth is not probed when ocr cannot run at all.
    expect(calls.some((call) => call.args[0] === "auth")).toBe(false);
  });

  it("refuses git older than 2.41 and names the upgrade command", async () => {
    const { host } = fakeHost({ gitVersion: "git version 2.40.1" });
    const action = await doctorAction(context(host), { configPath: goodConfigPath });
    expect(action.details["ready"]).toBe(false);
    expect(action.text).toContain("2.41");
    expect(action.text).toMatch(
      /`brew upgrade git`|`winget upgrade Git\.Git`|`sudo apt-get install --only-upgrade git`/,
    );
  });

  it("keeps auth informational when not signed in but a provider key works", async () => {
    const { host } = fakeHost({
      auth: { stdout: "Not signed in, run ocr auth login --provider chatgpt.\n" },
    });
    const report = await doctorReport(context(host), { configPath: goodConfigPath });
    expect(report.ready).toBe(true);
    expect(report.auth.signedIn).toBe(false);

    const action = await doctorAction(context(host), { configPath: goodConfigPath });
    expect(action.details["ready"]).toBe(true);
    expect(action.isError).toBe(false);
    expect(action.text).toContain("not signed in");
    expect(action.text).toContain("`ocr auth login`");
    expect(action.text).not.toContain("**auth**: not signed in ❌");
  });

  it("works in a repo with no commits and only needs history for diff modes", async () => {
    const empty = await mkdtemp(join(tmpdir(), "ocr-empty-"));
    try {
      const { host, calls } = fakeHost();
      const report = await doctorReport({ host, cwd: empty }, { configPath: goodConfigPath });
      expect(report.ready).toBe(true);
      const usage = calls.flatMap((call) => call.args);
      expect(usage).not.toContain("log");
      expect(usage).not.toContain("rev-parse");
      const action = await doctorAction({ host, cwd: empty }, { configPath: goodConfigPath });
      expect(action.text).toContain("only needed for diff modes");
      expect(action.text).toContain("before the first commit");
    } finally {
      await rm(empty, { recursive: true, force: true });
    }
  });
});

describe("/ocr-auth read-only helpers", () => {
  function authContext(host: ExecHost) {
    return { host, cwd: tmp, ...fakeUi() };
  }

  it("prints the login command and never executes it", async () => {
    const { host, calls } = fakeHost();
    const action = await authAction(authContext(host), { action: "login" });
    expect(action.isError).toBe(false);
    expect(action.text).toContain("ocr auth login");
    expect(action.details).toMatchObject({ ran: false, command: ["auth", "login"] });
    expect(calls).toEqual([]);
  });

  it("returns trimmed status output", async () => {
    const { host, calls } = fakeHost({ auth: { stdout: "\n Signed in as a@b.c \n\n" } });
    const action = await authAction(authContext(host), { action: "status" });
    expect(action.text).toContain("Signed in as a@b.c");
    expect(action.text).not.toContain("\n\n Signed in");
    expect(calls[0]?.args).toEqual(["auth", "status"]);
  });

  for (const [action, argv] of [
    ["providers", ["llm", "providers"]],
    ["models", ["llm", "models"]],
  ] as [AuthAction, string[]][]) {
    it(`runs ocr ${argv.join(" ")} for ${action}`, async () => {
      const { host, calls } = fakeHost();
      const result = await authAction(authContext(host), { action });
      expect(result.text).toContain("Signed in as test@example.com");
      expect(calls.at(-1)?.args).toEqual(argv);
    });
  }

  it("fails readably and redacts secrets from command output", async () => {
    const { host } = fakeHost({
      auth: {
        stdout: "",
        stderr:
          "no ChatGPT registration found; run ocr auth login --provider chatgpt\napi_key=sk-abcdef123456",
        code: 1,
      },
    });
    const action = await authAction(authContext(host), { action: "models" });
    expect(action.isError).toBe(true);
    expect(action.text).toContain("ocr auth login");
    expect(action.text).not.toContain("sk-abcdef123456");
    expect(action.text).toContain("***redacted***");
  });
});

/* -------------------------------------------------------------------------- */
/* `/ocr` router: path misroute                                               */
/* -------------------------------------------------------------------------- */

interface CommandLike {
  handler: (args: string, ctx: unknown) => Promise<void>;
}

function router(host: ExecHost) {
  const commands = new Map<string, CommandLike>();
  const messages: { content?: string }[] = [];
  const pi = {
    exec: host.exec.bind(host),
    registerTool(tool: unknown) {
      return tool;
    },
    registerCommand(name: string, command: CommandLike) {
      commands.set(name, command);
    },
    on() {
      return undefined;
    },
    sendMessage(message: { content?: string }) {
      messages.push(message);
    },
  };
  openCodeReviewExtension(pi as never);
  const ctx = { cwd: tmp, ...fakeUi() };
  return { commands, messages, ctx };
}

describe("/ocr router wiring", () => {
  it("dispatches setup without an install prompt", async () => {
    const { host, calls } = fakeHost();
    const registered = router(host);
    await registered.commands.get("ocr")?.handler("setup", registered.ctx);
    const text = registered.messages.map((message) => message.content ?? "").join("\n");
    expect(text).toContain("## OCR setup check");
    expect(text.endsWith("Run `/ocr-review --preview`, then `/ocr-review`.")).toBe(true);
    expect(calls.some((call) => call.command === "npm")).toBe(false);
  });

  it("dispatches auth login without running it", async () => {
    const { host, calls } = fakeHost();
    const registered = router(host);
    await registered.commands.get("ocr")?.handler("auth login", registered.ctx);
    const text = registered.messages.map((message) => message.content ?? "").join("\n");
    expect(text).toContain("ocr auth login");
    expect(calls).toEqual([]);
  });
});

describe("looksLikePath", () => {
  it("recognises separators, dot paths, spaces, extensions and line refs", () => {
    expect(looksLikePath("src/index.ts")).toBe(true);
    expect(looksLikePath("./src")).toBe(true);
    expect(looksLikePath(".")).toBe(true);
    expect(looksLikePath("src/my file.ts")).toBe(true);
    expect(looksLikePath("auth.ts:12")).toBe(true);
    expect(looksLikePath("C:\\repo\\auth.ts")).toBe(true);
  });

  it("leaves prose and versions alone", () => {
    expect(looksLikePath("Please focus on auth: token handling")).toBe(false);
    expect(looksLikePath("v1.2.0")).toBe(false);
    expect(looksLikePath("review the login flow")).toBe(false);
  });
});

describe("/ocr path misroute hint", () => {
  async function runRouter(input: string) {
    const { host } = fakeHost({ review: reviewFixture });
    const registered = router(host);
    const command = registered.commands.get("ocr");
    expect(command).toBeDefined();
    await command?.handler(input, registered.ctx);
    return registered.messages.map((message) => message.content ?? "").join("\n");
  }

  for (const [input, expected] of [
    ["review src/index.ts", "/ocr-scan --path src/index.ts"],
    ["review ./src", "/ocr-scan --path ./src"],
    ['review "src/my file.ts"', '/ocr-scan --path "src/my file.ts"'],
    ["review auth.ts:12", "/ocr-scan --path auth.ts:12"],
  ] as const) {
    it(`redirects ${input}`, async () => {
      const text = await runRouter(input);
      expect(text).toContain(
        "That looks like a path. Use `/ocr-scan --path <path>` to review the whole file.",
      );
      expect(text).toContain(`\`${expected}\``);
    });
  }

  it("keeps an explicit ref range as a review", async () => {
    const text = await runRouter("review --from main src/auth.ts");
    expect(text).not.toContain("That looks like a path");
  });
});
