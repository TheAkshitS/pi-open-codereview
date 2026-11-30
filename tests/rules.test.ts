import { describe, expect, it } from "vite-plus/test";
import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  mergeRuleGroups,
  ocrConfigPath,
  readOcrConfig,
  redactSecrets,
  renderRuleGroups,
  ruleTemplate,
  scaffoldRuleFile,
} from "../src/modes.ts";
import type { RuleGroup } from "../src/types.ts";

const groups: RuleGroup[] = [
  {
    groupId: 1,
    source: "system",
    pattern: "**/*.ts",
    files: ["a.ts", "b.ts"],
    rule: "RULE BODY",
  },
  {
    groupId: 2,
    source: "project",
    pattern: "**/*.js",
    files: ["b.ts", "c.js"],
    rule: "RULE BODY",
  },
  {
    groupId: 3,
    source: "system",
    pattern: "**/*.md",
    files: ["README.md"],
    rule: "OTHER",
  },
];

describe("rule resolution formatting", () => {
  it("merges identical rule bodies and dedupes files", () => {
    const merged = mergeRuleGroups(groups);
    expect(merged).toHaveLength(2);
    const first = merged[0];
    expect(first?.rule).toBe("RULE BODY");
    expect(first?.files).toEqual(["a.ts", "b.ts", "c.js"]);
    expect(first?.sources).toEqual(["system", "project"]);
    expect(first?.patterns).toEqual(["**/*.ts", "**/*.js"]);
  });

  it("renders sources, patterns, applicability and the rule body", () => {
    const text = renderRuleGroups(mergeRuleGroups(groups));
    expect(text).toContain("Rule 1 (system, project");
    expect(text).toContain("Applies to: a.ts, b.ts, c.js");
    expect(text).toContain("RULE BODY");
    expect(renderRuleGroups([])).toContain("No review rules resolved");
  });

  it("ships a valid scaffold template", () => {
    const template = ruleTemplate() as {
      rules: { path: string; rule: string; merge_system_rule: boolean }[];
    };
    expect(Array.isArray(template.rules)).toBe(true);
    expect(template.rules[0]?.path).toContain("**/*");
    expect(typeof template.rules[0]?.merge_system_rule).toBe("boolean");
  });
});

describe("scaffoldRuleFile", () => {
  it("creates .opencodereview/rule.json and is idempotent", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "ocr-rules-"));
    const first = await scaffoldRuleFile({ cwd, scope: "project" });
    expect(first.created).toBe(true);
    expect(first.path).toBe(join(cwd, ".opencodereview", "rule.json"));
    const onDisk = JSON.parse(await readFile(first.path, "utf8")) as { rules: unknown[] };
    expect(Array.isArray(onDisk.rules)).toBe(true);

    await writeFile(first.path, '{"rules":[]}\n', "utf8");
    const second = await scaffoldRuleFile({ cwd, scope: "project" });
    expect(second.created).toBe(false);
    expect(second.content).toEqual({ rules: [] });

    const overwritten = await scaffoldRuleFile({ cwd, scope: "project", overwrite: true });
    expect(overwritten.created).toBe(true);
    const after = JSON.parse(await readFile(first.path, "utf8")) as { rules: unknown[] };
    expect(after.rules.length).toBeGreaterThan(0);
  });

  it("writes global rules under the provided home", async () => {
    const home = await mkdtemp(join(tmpdir(), "ocr-home-"));
    const result = await scaffoldRuleFile({ cwd: "/tmp", scope: "global", home });
    expect(result.path).toBe(join(home, ".opencodereview", "rule.json"));
  });

  it("names an existing broken rule file instead of failing to parse it", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "ocr-rules-"));
    const file = join(cwd, ".opencodereview", "rule.json");
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, "{ not json");
    await expect(scaffoldRuleFile({ cwd, scope: "project" })).rejects.toThrow(/not valid JSON/u);
    expect(await readFile(file, "utf8")).toBe("{ not json");
  });
});

describe("config redaction", () => {
  it("redacts credentials recursively but keeps structure", () => {
    const redacted = redactSecrets({
      provider: "openai",
      api_key: "sk-secret",
      providers: {
        openai: { api_key: "sk-x", url: "https://api.openai.com/v1", auth_header: "Bearer x" },
      },
    }) as Record<string, unknown>;
    expect(redacted["api_key"]).toBe("***redacted***");
    const providers = redacted["providers"] as Record<string, Record<string, unknown>>;
    expect(providers["openai"]?.["api_key"]).toBe("***redacted***");
    expect(providers["openai"]?.["url"]).toBe("https://api.openai.com/v1");
    expect(providers["openai"]?.["auth_header"]).toBe("***redacted***");
  });

  it("reports a missing config without creating it", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ocr-config-"));
    const view = await readOcrConfig(join(dir, "missing.json"));
    expect(view.exists).toBe(false);
    expect(view.path).toContain("missing.json");
  });

  it("reads a config read-only and exposes both views", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ocr-config-"));
    const path = join(dir, "config.json");
    await writeFile(path, JSON.stringify({ provider: "x", llm: { auth_token: "secret" } }), "utf8");
    const view = await readOcrConfig(path);
    expect(view.exists).toBe(true);
    expect((view.redacted as Record<string, unknown>)["llm"]).toEqual({
      auth_token: "***redacted***",
    });
    expect((view.config as { llm: { auth_token: string } }).llm.auth_token).toBe("secret");
  });

  it("defaults to ~/.opencodereview/config.json", () => {
    expect(ocrConfigPath("/home/x")).toBe("/home/x/.opencodereview/config.json");
  });
});

describe("redactSecrets", () => {
  it("redacts the common credential spellings, not just password/token", () => {
    expect(
      redactSecrets({
        passwd: "p",
        clientSecret: "c",
        private_key: "k",
        access_key: "a",
        authorization: "Bearer x",
        endpoint: "https://example.test",
      }),
    ).toEqual({
      passwd: "***redacted***",
      clientSecret: "***redacted***",
      private_key: "***redacted***",
      access_key: "***redacted***",
      authorization: "***redacted***",
      endpoint: "https://example.test",
    });
  });
});
