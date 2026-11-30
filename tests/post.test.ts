import { describe, expect, it } from "vite-plus/test";
import {
  postPrReview,
  preparePrRefs,
  toInlineComments,
  viewPr,
  type PrInfo,
} from "../src/modes.ts";
import type { ExecHost, Finding } from "../src/types.ts";

const pr: PrInfo = {
  tool: "gh",
  number: 7,
  title: "Add rounding",
  body: "",
  baseRef: "main",
  headRef: "feat",
  url: "https://github.com/acme/shop/pull/7",
  repoSlug: "acme/shop",
};

const finding: Finding = {
  path: "src/a.ts",
  content: "Rounds the wrong way",
  severity: "high",
  startLine: 3,
  endLine: 3,
};

/** Host that replays `responses` in order and records every argv. */
function scriptedHost(responses: { code: number; stdout?: string; stderr?: string }[]): {
  host: ExecHost;
  calls: string[][];
} {
  const calls: string[][] = [];
  let index = 0;
  const host: ExecHost = {
    async exec(command, args) {
      calls.push([command, ...args]);
      const response = responses[Math.min(index, responses.length - 1)];
      index += 1;
      return {
        stdout: response?.stdout ?? "",
        stderr: response?.stderr ?? "",
        code: response?.code ?? 0,
      };
    },
  };
  return { host, calls };
}

describe("postPrReview", () => {
  it("retries body-only when GitHub rejects the inline comments", async () => {
    const { host, calls } = scriptedHost([
      { code: 1, stderr: "gh: Validation Failed (422) line is not part of the diff" },
      { code: 0 },
    ]);
    const result = await postPrReview(host, "/tmp", pr, [finding], async () => true);
    expect(result.posted).toBe(true);
    expect(calls).toHaveLength(2);
    expect(result.message).toContain("review body");
  });

  it("does not retry when the failure is not a validation error", async () => {
    const { host, calls } = scriptedHost([{ code: 1, stderr: "gh: could not resolve host" }]);
    const result = await postPrReview(host, "/tmp", pr, [finding], async () => true);
    expect(result.posted).toBe(false);
    expect(calls).toHaveLength(1);
    expect(result.message).toContain("could not resolve host");
  });

  it("sends nothing until the confirmation resolves true", async () => {
    const { host, calls } = scriptedHost([{ code: 0 }]);
    const result = await postPrReview(host, "/tmp", pr, [finding], async () => false);
    expect(result.posted).toBe(false);
    expect(calls).toHaveLength(0);
  });

  it("reports a failed glab note as an error instead of success", async () => {
    const { host } = scriptedHost([{ code: 1, stderr: "glab: forbidden" }]);
    const result = await postPrReview(
      host,
      "/tmp",
      { ...pr, tool: "glab" },
      [finding],
      async () => true,
    );
    expect(result.posted).toBe(false);
    expect(result.failed).toBe(true);
  });
});

describe("toInlineComments", () => {
  it("sends a multi-line suggestion as a range", () => {
    const comments = toInlineComments([
      { ...finding, startLine: 3, endLine: 6, suggestionCode: "a\nb\nc\nd" },
    ]);
    expect(comments[0]).toMatchObject({
      line: 6,
      side: "RIGHT",
      start_line: 3,
      start_side: "RIGHT",
    });
  });

  it("keeps a single-line suggestion single-line", () => {
    const comments = toInlineComments([
      { ...finding, startLine: 3, endLine: 3, suggestionCode: "a" },
    ]);
    expect(comments[0]).not.toHaveProperty("start_line");
  });
});

describe("preparePrRefs", () => {
  it("fetches a fork PR from the remote that hosts it, not origin", async () => {
    const { host, calls } = scriptedHost([
      {
        code: 0,
        stdout: [
          "origin\tgit@github.com:me/shop.git (fetch)",
          "upstream\tgit@github.com:acme/shop.git (fetch)",
        ].join("\n"),
      },
      { code: 0 },
      { code: 0 },
    ]);
    const refs = await preparePrRefs(host, "/tmp", pr);
    expect(calls[1]?.slice(0, 4)).toEqual(["git", "fetch", "--no-tags", "upstream"]);
    expect(refs.from).toBe("upstream/main");
  });
});

describe("viewPr", () => {
  it("accepts a nested GitLab group and records the full repository path", async () => {
    const url = "https://gitlab.com/group/sub/repo/-/merge_requests/7";
    const { host } = scriptedHost([
      {
        code: 0,
        stdout: "origin\tgit@gitlab.com:group/sub/repo.git (fetch)\n",
      },
      {
        code: 0,
        stdout: JSON.stringify({
          iid: 7,
          title: "Nested group MR",
          description: "",
          source_branch: "feat",
          target_branch: "main",
          web_url: url,
        }),
      },
    ]);

    const result = await viewPr(host, "/tmp", url, "glab");
    expect(result.number).toBe(7);
    expect(result.repoSlug).toBe("group/sub/repo");
  });
});
