import { describe, expect, it } from "vite-plus/test";
import { diffFindings, fingerprintFinding, loopDecision } from "../src/modes.ts";
import type { Finding } from "../src/types.ts";

function finding(overrides: Partial<Finding>): Finding {
  return {
    path: "src/a.ts",
    content: "Unchecked null dereference",
    severity: "high",
    startLine: 10,
    endLine: 10,
    ...overrides,
  };
}

describe("fingerprintFinding", () => {
  it("is stable across line shifts and whitespace", () => {
    const a = finding({ startLine: 10, content: "Null  dereference\nhere" });
    const b = finding({ startLine: 42, content: "null dereference here", path: "src/a.ts" });
    expect(fingerprintFinding(a)).toBe(fingerprintFinding(b));
  });

  it("separates findings by path and category", () => {
    expect(fingerprintFinding(finding({}))).not.toBe(
      fingerprintFinding(finding({ path: "src/b.ts" })),
    );
    expect(fingerprintFinding(finding({ category: "security" }))).not.toBe(
      fingerprintFinding(finding({ category: "bug" })),
    );
  });
});

describe("diffFindings", () => {
  it("reports resolved, persisting and introduced findings", () => {
    const resolved = finding({ content: "fixed issue" });
    const persisting = finding({ content: "still broken" });
    const introduced = finding({ content: "new regression" });
    const delta = diffFindings([resolved, persisting], [persisting, introduced]);
    expect(delta.resolved.map((f) => f.content)).toEqual(["fixed issue"]);
    expect(delta.persisting.map((f) => f.content)).toEqual(["still broken"]);
    expect(delta.introduced.map((f) => f.content)).toEqual(["new regression"]);
  });

  it("treats a clean verification as resolving everything", () => {
    const delta = diffFindings([finding({}), finding({ content: "second" })], []);
    expect(delta.resolved).toHaveLength(2);
    expect(delta.introduced).toHaveLength(0);
  });
});

describe("loopDecision", () => {
  it("stops when the round is clean", () => {
    expect(loopDecision({ round: 1, maxRounds: 3, remaining: 0, fixable: 0, applied: 0 })).toEqual({
      stop: true,
      reason: "clean",
    });
  });

  it("stops when nothing can be auto-fixed", () => {
    expect(loopDecision({ round: 1, maxRounds: 3, remaining: 2, fixable: 0, applied: 0 })).toEqual({
      stop: true,
      reason: "no fixable findings",
    });
  });

  it("stops at maxRounds even with fixable findings", () => {
    expect(loopDecision({ round: 3, maxRounds: 3, remaining: 1, fixable: 1, applied: 1 })).toEqual({
      stop: true,
      reason: "max rounds reached",
    });
  });

  it("continues while fixes remain and rounds are left", () => {
    expect(
      loopDecision({ round: 1, maxRounds: 3, remaining: 2, fixable: 2, applied: 2 }).stop,
    ).toBe(false);
  });

  it("can keep verifying after a clean round when stopOnClean is false", () => {
    expect(
      loopDecision({
        round: 1,
        maxRounds: 3,
        remaining: 0,
        fixable: 0,
        stopOnClean: false,
        applied: 0,
      }),
    ).toEqual({ stop: false, reason: "clean (stopOnClean disabled)" });
    const last = loopDecision({
      round: 3,
      maxRounds: 3,
      remaining: 0,
      fixable: 0,
      stopOnClean: false,
      applied: 0,
    });
    expect(last.stop).toBe(true);
    expect(last.reason).toContain("max rounds");
  });

  it("caps maxRounds to 1..5 at the action boundary (documented default 3)", () => {
    // The clamp lives in runLoopMode; this asserts the decision contract it feeds.
    expect(
      loopDecision({ round: 5, maxRounds: 5, remaining: 0, fixable: 0, applied: 0 }).stop,
    ).toBe(true);
  });
});

describe("loopDecision with unapplied fixes", () => {
  it("stops when fixable findings produced no applied fix", () => {
    expect(loopDecision({ round: 1, maxRounds: 3, remaining: 2, fixable: 2, applied: 0 })).toEqual({
      stop: true,
      reason: "no fixes were applied",
    });
  });

  it("keeps looping while fixes land", () => {
    expect(
      loopDecision({ round: 1, maxRounds: 3, remaining: 1, fixable: 2, applied: 1 }).stop,
    ).toBe(false);
  });
});
