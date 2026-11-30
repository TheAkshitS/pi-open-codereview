/**
 * `/ocr-sessions`: parse `ocr session list --json`, skip unusable entries, and
 * resume the selected session through the normal review path.
 */

import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseSessionList, sessionsAction } from "../src/actions.ts";
import { ocrBin } from "../src/cli.ts";
import type { ExecHost, ExecResultLike, JsonValue } from "../src/types.ts";
import { readFixture } from "./helpers.ts";

const goodId = "4ab2a984-a937-4cce-b72b-73d182c9328b";
const abortedId = "11111111-2222-3333-4444-555555555555";
const staleId = "99999999-8888-7777-6666-555555555555";

function ok(stdout = ""): ExecResultLike {
  return { stdout, stderr: "", code: 0, killed: false };
}

interface Call {
  args: string[];
}

function sessionsHost(sessions: unknown, review: unknown): { host: ExecHost; calls: Call[] } {
  const calls: Call[] = [];
  const host: ExecHost = {
    async exec(command, args) {
      if (command !== ocrBin()) throw new Error(`unexpected command ${command}`);
      calls.push({ args: [...args] });
      if (args[0] === "session" && args[1] === "list") {
        return ok(JSON.stringify(sessions));
      }
      if (args[0] === "review" || args[0] === "scan") return ok(JSON.stringify(review));
      throw new Error(`unexpected ocr args ${args.join(" ")}`);
    },
  };
  return { host, calls };
}

function fakeUi(chooseFirst: boolean) {
  const selected: string[] = [];
  const ui = {
    async select(_title: string, options: string[]) {
      if (!chooseFirst) return undefined;
      const first = options[0];
      if (first !== undefined) selected.push(first);
      return first;
    },
    async confirm() {
      return false;
    },
    notify() {},
    setStatus() {},
    setWidget() {},
    setEditorText() {},
  };
  return { ui, selected };
}

const tmp = await mkdtemp(join(tmpdir(), "ocr-sessions-"));
const existingFile = join(tmp, "session.jsonl");
const reviewFixture = await readFixture("review-1.14.json");

beforeAll(async () => {
  await writeFile(existingFile, "{}\n", "utf8");
});

afterAll(async () => {
  await rm(tmp, { recursive: true, force: true });
});

const entries: JsonValue[] = [
  {
    session_id: goodId,
    review_mode: "review",
    start_time: "2026-11-29T19:23:05Z",
    completed_files: 3,
    total_comments: 5,
    file_path: existingFile,
  },
  {
    session_id: abortedId,
    review_mode: "review",
    aborted: true,
    file_path: existingFile,
  },
  {
    session_id: staleId,
    review_mode: "full_scan",
    file_path: join(tmp, "deleted.jsonl"),
  },
  { not_a_session: true },
];

describe("parseSessionList", () => {
  it("keeps valid sessions and explains every skipped entry", () => {
    const listing = parseSessionList(entries);
    expect(listing.sessions.map((session) => session.id)).toEqual([goodId, staleId]);
    expect(listing.sessions[0]).toMatchObject({
      mode: "review",
      files: 3,
      comments: 5,
    });
    expect(listing.skipped).toEqual([
      { id: abortedId, reason: "aborted before it finished" },
      { reason: "Entry has no valid session id." },
    ]);
  });

  it("rejects a non-array payload readably", () => {
    const listing = parseSessionList({ nope: true });
    expect(listing.sessions).toEqual([]);
    expect(listing.skipped[0]?.reason).toContain("did not return a JSON array");
  });
});

describe("sessionsAction", () => {
  it("skips a missing session file and resumes the selected id with --resume", async () => {
    const { host, calls } = sessionsHost(entries, reviewFixture);
    const { ui, selected } = fakeUi(true);
    const action = await sessionsAction({ host, cwd: tmp, ui });

    expect(action.isError).toBe(false);
    expect(selected).toHaveLength(1);
    expect(selected[0]).toContain(goodId);
    expect(selected[0]).not.toContain(staleId);
    expect(calls[0]?.args).toEqual(["session", "list", "--json"]);

    const review = calls.find((call) => call.args[0] === "review");
    expect(review?.args).toContain("--resume");
    expect(review?.args[review.args.indexOf("--resume") + 1]).toBe(goodId);
    expect(action.details["resumed"]).toBe(goodId);
    expect(action.details["skipped"]).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: staleId, reason: expect.stringContaining("missing") }),
      ]),
    );
    expect(action.text).toContain(`Resuming OCR session \`${goodId}\``);
    expect(action.text).toContain("session file is missing");
  });

  it("resumes a scan-mode session through the scan path", async () => {
    const scanId = "22222222-3333-4444-5555-666666666666";
    const { host, calls } = sessionsHost(
      [
        {
          session_id: scanId,
          review_mode: "full_scan",
          start_time: "2026-11-29T20:00:00Z",
          completed_files: 1,
          total_comments: 2,
          file_path: existingFile,
        },
      ],
      reviewFixture,
    );
    const { ui, selected } = fakeUi(true);
    const action = await sessionsAction({ host, cwd: tmp, ui });

    expect(action.isError).toBe(false);
    expect(selected[0]).toContain(scanId);
    const scan = calls.find((call) => call.args[0] === "scan");
    expect(scan?.args).toContain("--resume");
    const resumeFlag = scan?.args.indexOf("--resume") ?? -1;
    expect(scan?.args[resumeFlag + 1]).toBe(scanId);
    expect(calls.some((call) => call.args[0] === "review")).toBe(false);
    expect(action.details["resumed"]).toBe(scanId);
  });

  it("does not run a review when the picker is cancelled", async () => {
    const { host, calls } = sessionsHost(entries, reviewFixture);
    const { ui } = fakeUi(false);
    const action = await sessionsAction({ host, cwd: tmp, ui });
    expect(action.isError).toBe(false);
    expect(action.text).toContain("No session selected");
    expect(calls.some((call) => call.args[0] === "review")).toBe(false);
  });

  it("reports when every saved session is unusable", async () => {
    const { host, calls } = sessionsHost(entries.slice(1, 3), reviewFixture);
    const { ui } = fakeUi(true);
    const action = await sessionsAction({ host, cwd: tmp, ui });
    expect(action.text).toContain("No resumable review sessions");
    expect(action.text).toContain("aborted before it finished");
    expect(action.text).toContain("session file is missing");
    expect(calls.some((call) => call.args[0] === "review")).toBe(false);
  });
});
