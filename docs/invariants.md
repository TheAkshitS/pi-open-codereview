# Invariants

Load-bearing behaviour guarantees. Breaking one is a bug, not a style regression.

## No shell strings

Every `ocr`, `git` and `gh` invocation receives a structured argument array. No shell is ever involved, and user-supplied strings are validated before they can reach `ocr`. Enforced in `src/cli.ts` and `src/args.ts`; covered by `tests/args.test.ts`.

Do not "simplify" a call site into a template string, a concatenated command, or `exec`.

## Results are never silently truncated

JSON is written via `--output` to a temp file and then read. If the file is missing, fall back to stdout. Large reviews must not be cut off by stdout limits.

## The same run also streams progress

Long runs use `pi.exec`'s streaming variant (`src/spawn.ts`), which captures stdout and stderr independently with a 64 MB cap per stream and settles even when a grandchild keeps the inherited pipes open. `src/progress.ts` forwards only `[ocr] …` lines, strips ANSI, shortens each status to 72 characters and coalesces bursts to at most one update per 400 ms. Progress is decoration: it never replaces the parsed result, and `--progress off` silences it without changing the run.

## Failures stay readable

Non-zero exits, timeouts and signals become readable errors. A truncated run says so and reports the session id, so it can be continued with `--resume`.

## Missing prerequisites

- A missing `ocr` produces an install hint; commands ask before installing anything.
- git < 2.41 is refused, naming the detected version.

## Fixes are conservative

Findings without a machine-applicable suggestion are never auto-fixed. Ambiguous or missing `existing_code` matches are skipped and reported rather than guessed at.

## Secrets stay redacted

Config output reproduces secrets redacted unless `--reveal` is explicitly passed.

## Posting needs consent

PR comments and MR notes are never posted without a confirmation dialog. `ocr_pr` posts only after explicit confirmation.
