import { describe, expect, it } from "vite-plus/test";
import {
  DELEGATE_FLAGS,
  FIX_FLAGS,
  LOOP_FLAGS,
  PR_FLAGS,
  REVIEW_FLAGS,
  SCAN_FLAGS,
  parseFlags,
  type FlagDef,
  type FlagTable,
} from "../src/args.ts";
import {
  FLAG_EXEMPTIONS,
  delegateParamsFrom,
  fixParamsFrom,
  loopParamsFrom,
  prParamsFrom,
  reviewParamsFrom,
  scanParamsFrom,
  unsupportedFlagErrors,
} from "../src/index.ts";
import { buildReviewArgs, buildScanArgs } from "../src/cli.ts";

type FlagValues = ReturnType<typeof parseFlags>["flags"];
type Mapper = (flags: FlagValues) => object;

interface CommandCase {
  command: string;
  table: FlagTable;
  map: Mapper;
}

const COMMANDS: CommandCase[] = [
  { command: "review", table: REVIEW_FLAGS, map: reviewParamsFrom },
  { command: "scan", table: SCAN_FLAGS, map: scanParamsFrom },
  { command: "fix", table: FIX_FLAGS, map: fixParamsFrom },
  { command: "loop", table: LOOP_FLAGS, map: loopParamsFrom },
  { command: "pr", table: PR_FLAGS, map: prParamsFrom },
  { command: "delegate", table: DELEGATE_FLAGS, map: delegateParamsFrom },
];

/** A value that parses for the flag's type/enum. */
function sampleValue(def: FlagDef): string | undefined {
  if (def.type === "boolean") return undefined;
  if (def.type === "number") return "5";
  return def.values?.[0] ?? "sample";
}

function tokensFor(flag: string, def: FlagDef): string[] {
  const value = sampleValue(def);
  return value === undefined ? [flag] : [flag, value];
}

const has = (params: object, key: string): boolean =>
  Object.prototype.hasOwnProperty.call(params, key);

describe("flag tables have no silent drops", () => {
  for (const { command, table, map } of COMMANDS) {
    describe(`/ocr-${command}`, () => {
      for (const [flag, def] of Object.entries(table)) {
        it(`${flag} is forwarded or explicitly exempt`, () => {
          const parsed = parseFlags(tokensFor(flag, def), table);
          expect(parsed.errors).toEqual([]);

          const params = map(parsed.flags);
          if (has(params, def.key)) return;

          const exemption = FLAG_EXEMPTIONS[command]?.[def.key];
          expect(
            exemption,
            `${flag} (${def.key}) is neither in ${command} params nor in FLAG_EXEMPTIONS`,
          ).toBeDefined();
          expect(exemption?.reason.length).toBeGreaterThan(0);
        });
      }
    });
  }
});

describe("documented flags reach their parameters", () => {
  it("/ocr-review --max-tokens-budget reaches ReviewParams.maxTokensBudget", () => {
    const parsed = parseFlags(["--max-tokens-budget", "50000"], REVIEW_FLAGS);

    expect(parsed.errors).toEqual([]);
    const params = reviewParamsFrom(parsed.flags);
    expect(params.maxTokensBudget).toBe(50_000);

    // The contract is the argv, not an intermediate object.
    const argv = buildReviewArgs(params, "out.json", "agent");
    expect(argv[argv.indexOf("--max-tokens-budget") + 1]).toBe("50000");
    expect(argv[argv.indexOf("--output") + 1]).toBe("out.json");
  });

  it("/ocr-scan budget flags reach the scan argv", () => {
    const parsed = parseFlags(["--max-tokens-budget", "7", "--max-git-procs", "2"], SCAN_FLAGS);
    const argv = buildScanArgs(scanParamsFrom(parsed.flags), "out.json", "agent");
    expect(argv[argv.indexOf("--max-tokens-budget") + 1]).toBe("7");
    expect(argv[argv.indexOf("--max-git-procs") + 1]).toBe("2");
  });

  it("/ocr-review --max-tokens, --max-tools and --no-filter are forwarded", () => {
    const parsed = parseFlags(
      ["--max-tokens", "1000", "--max-tools", "4", "--no-filter"],
      REVIEW_FLAGS,
    );

    const params = reviewParamsFrom(parsed.flags);
    expect(params.maxTokens).toBe(1000);
    expect(params.maxTools).toBe(4);
    expect(params.noFilter).toBe(true);
  });

  it("/ocr-scan --effort high is an explicit unsupported error", () => {
    const parsed = parseFlags(["--effort", "high"], SCAN_FLAGS);

    expect(parsed.errors).toEqual([]);
    const errors = unsupportedFlagErrors("scan", parsed.flags);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("--effort is not supported by /ocr-scan");
  });

  it("/ocr-scan rejects --from/--to/--commit instead of dropping them", () => {
    for (const flag of ["--from", "--to", "--commit"]) {
      const parsed = parseFlags([flag, "main"], SCAN_FLAGS);
      const errors = unsupportedFlagErrors("scan", parsed.flags);
      expect(errors[0]).toContain(`${flag} is not supported by /ocr-scan`);
    }
  });

  it("/ocr-scan forwards its budget, git and no-* flags", () => {
    const parsed = parseFlags(
      [
        "--max-tokens",
        "100",
        "--max-tokens-budget",
        "200",
        "--max-tools",
        "3",
        "--max-git-procs",
        "4",
        "--no-dedup",
        "--no-summary",
      ],
      SCAN_FLAGS,
    );

    const params = scanParamsFrom(parsed.flags);
    expect(params.maxTokens).toBe(100);
    expect(params.maxTokensBudget).toBe(200);
    expect(params.maxTools).toBe(3);
    expect(params.maxGitProcs).toBe(4);
    expect(params.noDedup).toBe(true);
    expect(params.noSummary).toBe(true);
  });

  it("/ocr-pr 1 --model m forwards model", () => {
    const parsed = parseFlags(["1", "--model", "m"], PR_FLAGS);

    expect(parsed.positionals).toEqual(["1"]);
    expect(prParamsFrom(parsed.flags).model).toBe("m");
    expect(unsupportedFlagErrors("pr", parsed.flags)).toEqual([]);
  });

  it("/ocr-pr rejects --from/--to/--commit because the PR ref sets the range", () => {
    for (const flag of ["--from", "--to", "--commit"]) {
      const parsed = parseFlags(["1", flag, "main"], PR_FLAGS);
      const errors = unsupportedFlagErrors("pr", parsed.flags);
      expect(errors[0]).toContain(`${flag} is not supported by /ocr-pr`);
    }
  });

  it("/ocr-fix --include-low-confidence parses and sets includeLowConfidence", () => {
    const parsed = parseFlags(["--include-low-confidence"], FIX_FLAGS);

    expect(parsed.errors).toEqual([]);
    expect(fixParamsFrom(parsed.flags).includeLowConfidence).toBe(true);
  });

  it("/ocr-review-delegate forwards background-file and rejects unsupported overrides", () => {
    const forwarded = parseFlags(["--background-file", "ctx.md"], DELEGATE_FLAGS);
    expect(delegateParamsFrom(forwarded.flags).backgroundFile).toBe("ctx.md");

    const rejected = parseFlags(["--concurrency", "4"], DELEGATE_FLAGS);
    expect(unsupportedFlagErrors("delegate", rejected.flags)[0]).toContain(
      "--concurrency is not supported by /ocr-review-delegate",
    );
  });

  it("/ocr-loop --scan selects scan mode and --no-stop-on-clean is inverted", () => {
    const parsed = parseFlags(["--scan", "--no-stop-on-clean"], LOOP_FLAGS);

    const params = loopParamsFrom(parsed.flags);
    expect(params.mode).toBe("scan");
    expect(params.stopOnClean).toBe(false);
  });
});
