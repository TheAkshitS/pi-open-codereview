# Invariants

Load-bearing behaviour guarantees. Breaking one is a bug, not a style regression.

## No shell strings

Every `ocr`, `git`, `gh`, `glab` and `npm` invocation receives a structured argument array. No shell is ever involved, and user-supplied strings are validated before they can reach `ocr`. Enforced in `src/cli.ts` and `src/args.ts`; covered by `tests/args.test.ts`.

Do not "simplify" a call site into a template string, a concatenated command, or `exec`.

## Results are never silently truncated

JSON is written via `--output` to a temp file and then read. If the file is missing, fall back to stdout. Large reviews must not be cut off by stdout limits.

A file the run never touched is a leftover from an earlier run and must be ignored, not read. The runner compares mtimes instead of deleting the file first, so a failed run cannot destroy output the user asked to keep. A result above the size ceiling fails loudly rather than quietly falling back to stdout.

Log lines around the payload are tolerated, but only a bracketed range that actually closes: scan forward from the first `{`/`[` with a depth counter and ignore brackets inside strings. Never guess the end from the last `}` or `]` in the text, or trailing log lines hide a valid result.

## The same run also streams progress

Long runs use `pi.exec`'s streaming variant (`src/spawn.ts`), which captures stdout and stderr independently and settles even when a grandchild keeps the inherited pipes open. This extension wires a 32 MB cap per stream (`MAX_OUTPUT_BYTES` in `src/cli.ts`; `spawn.ts`'s standalone default is 64 MB). `src/progress.ts` forwards only `[ocr] …` lines, strips ANSI, shortens each status to 72 characters and coalesces bursts to at most one update per 400 ms. ocr emits progress only for the `human` audience, so streaming selects `--audience human` and a silent run uses `agent`; the JSON parser never depends on the audience. Progress is decoration: it never replaces the parsed result, and `--progress off` silences it without changing findings.

## Failures stay readable

Non-zero exits, timeouts, caller aborts and signals become readable errors. A caller abort is `cancelled`, not a timeout; a truncated run says so and reports the session id, so it can be continued with `--resume`. Error tails are redacted with the same credential rules as config output.

## Missing prerequisites

- A missing `ocr` produces an install hint; commands ask before installing anything.
- `ocr` outside the supported `>=1.14 <2` range is refused, naming the detected version. Commands and tools use the same check (except read-only diagnostics `/ocr-setup` and `/ocr-auth`, and `ocr_config`, so config inspection still works when `ocr` is absent).
- git < 2.41 is refused, naming the detected version. Tools check git too, not only commands.

## Fixes are conservative

Findings without a machine-applicable suggestion are never auto-fixed. Ambiguous or missing `existing_code` matches are skipped and reported rather than guessed at.

`ocr` reports paths relative to the reviewed root, which is `--repo` when given. Fixes resolve against that same root (`applyFixes`' `workspace`), never against the session cwd, or a run pointed at another checkout would edit a same-named file here. Containment is checked twice: textually, then by resolving the parent with `realpath`, so a symlinked directory cannot redirect a write outside the workspace. The final component may not itself be a symlink.

Writes use a random `O_EXCL` temp file beside the target, preserve the original mode, and rename into place. Same-file findings apply bottom-up so an earlier edit cannot shift a later `startLine`. A failed or externally-modified write is reported per file; already-written files stay written, and the rest of the batch's report is not discarded. Concurrent fixes in one workspace are serialized.

A model-initiated fix needs explicit consent: `ocr_fix` plans unless called with `apply: true`, `ocr_loop` requires it, and a UI confirmation is used when available. Slash commands remain explicit user actions.

## Secrets stay redacted

Config output reproduces secrets redacted unless `--reveal` is explicitly passed. A rejected config value is described by the rule it broke, never echoed: values passed to `config set` are usually API keys. Error tails, `OcrError` messages/hints, and detail hints are redacted before they reach chat, including output from `git`, `gh` and `glab`.

## Posting needs consent

PR comments and MR notes are never posted without a confirmation dialog. `ocr_pr` posts only after explicit confirmation.

Consent covers one review. When GitHub rejects it because a comment sits outside the diff (422), retry once with the same body and no inline comments so the findings still land. Retry only on a validation failure — a network error may already have created the review, and a blind retry would post it twice.
