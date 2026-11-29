# pi-open-codereview

<img align="right" width="112" height="112" src="assets/icon.svg" alt="pi-open-codereview icon">

[Open Code Review](https://open-codereview.ai/) (ocr) inside [pi](https://pi.dev): independent, multi-agent
review of your changes, whole-file scans, delegation to pi's own model, safe
auto-fixes, a fix-and-re-review loop, in-pi config/rule inspection, the session
viewer, and GitHub PR / GitLab MR review.

- **No second LLM configuration for delegation.** `ocr_delegate` uses ocr's
  deterministic pipeline (file discovery, diff/range resolution, rule
  resolution) and lets the active pi session model do the reviewing.
- **No shell strings.** Every `ocr`/`git`/`gh` call receives a structured
  argument array; refs, paths and enum flags are validated before use.
- **No truncated results.** Reviews are captured through `--output <file>` and
  parsed as JSON; the chat gets a concise, severity-ranked summary.
- **No surprises.** Installing the `ocr` binary requires an explicit
  confirmation; PR comments need an explicit confirmation; the extension never
  rewrites `~/.opencodereview/config.json` on its own.

## Requirements

| Tool          | Version                 | Notes                                        |
| ------------- | ----------------------- | -------------------------------------------- |
| node          | >= 26.13.1 (latest LTS) | pinned in `.node-version`                    |
| `ocr`         | >= 1.14                 | `npm i -g @alibaba-group/open-code-review`   |
| git           | >= 2.41                 | checked on every workflow that reads history |
| `gh` / `glab` | optional                | only for `/ocr-pr`                           |

`OCR_BIN` overrides the binary name/path (default `ocr`). `ocr` itself is documented at <https://open-codereview.ai/>.

## Install

```bash
# from GitHub
pi install git:github.com/TheAkshitS/pi-open-codereview

# from a local checkout
pi install ./pi-open-codereview

# once published to npm
pi install npm:pi-open-codereview

# quick, no-install trial
pi -e ./pi-open-codereview/src/index.ts
```

pi reads the `pi.extensions` / `pi.skills` manifest in `package.json`; the
bundled skill is available as `/skill:open-code-review`.

## Commands

| Command                | What it does                                                   |
| ---------------------- | -------------------------------------------------------------- |
| `/ocr …`               | Unified router: explicit subcommands or natural language.      |
| `/ocr-review`          | Review workspace changes, a ref range or one commit.           |
| `/ocr-review-delegate` | ocr discovers files/rules/diff; pi's model reviews.            |
| `/ocr-scan`            | Scan whole files (no diff needed).                             |
| `/ocr-fix`             | Apply high-confidence fixes in the workspace.                  |
| `/ocr-loop`            | Fix → re-review → verify, up to 5 rounds.                      |
| `/ocr-config`          | Show/set/unset ocr config and run `ocr llm test`.              |
| `/ocr-rules`           | Show effective rules or scaffold `.opencodereview/rule.json`.  |
| `/ocr-viewer`          | Start `ocr viewer` (reusing a running one) and return its URL. |
| `/ocr-pr`              | Review a PR/MR, optionally post line-level comments.           |

### `/ocr` routing

```text
/ocr review src/auth focusing on auth bypass and race conditions
/ocr scan the whole repo for hardcoded secrets
/ocr fix the high severity findings on this branch
/ocr loop until clean
/ocr config show
/ocr rules check src/auth/session.ts
/ocr pr 1234
```

An explicit subcommand is used verbatim; otherwise the request is routed by
keywords and free text becomes `--background` context. `/ocr <anything else>`
is treated as a review.

```mermaid
flowchart TD
  cmd["/ocr* slash command"] -->|text| infer["args.ts inferSubcommand<br/>explicit subcommand wins, else keywords"]
  infer --> parse["args.ts parseFlags<br/>typed flags, never a shell string"]
  tool["ocr_* tool call"] -->|typed params| action
  parse --> action["actions.ts<br/>one action per command"]
  action --> mode["modes.ts<br/>review · scan · delegate · fix · loop"]
  mode --> cli["cli.ts<br/>argv array"]
  cli --> bin[("ocr binary")]
  mode --> ui["ui.ts<br/>summary, navigator, fix report"]
  ui --> turn["pi turn<br/>content + details"]
```

### Review examples

```bash
/ocr-review                                   # staged + unstaged + untracked
/ocr-review --from main                       # branch vs main (merge-base)
/ocr-review --from origin/main --to HEAD --effort high
/ocr-review -c HEAD~1 --analysis              # one commit + impact analysis
/ocr-review -b "billing rewrite: no schema changes allowed"
/ocr-review --preview                         # file list only, no LLM call
/ocr-review --confidence all                  # include medium/low
/ocr-review --resume 8a2e2b5d-f1e0-479e-8ea6-b7f531107281
/ocr-review --output .ocr/review.json         # keep the full JSON
```

### Scan examples

```bash
/ocr-scan
/ocr-scan --path src/auth,src/db
/ocr-scan --exclude '**/generated/*,**/testdata/*'
/ocr-scan --preview
```

`ocr scan` in 1.14.x has no `--effort` or ref flags; the command exposes the
flags the binary actually supports.

### Delegate example

```bash
/ocr-review-delegate --from main
```

Runs only deterministic ocr commands:

1. `ocr delegate preview --format json` → reviewable files + mode/repository.
2. `ocr delegate rule --format json -- <paths…>` → resolved rules (chunked).
3. `git show`/`git diff`/untracked content → a bounded diff (200 KB cap).

The result is a review packet written for the active model: file list, resolved
rules, diff, and instructions. No OCR LLM call, no API key.

### Fix and loop

```bash
/ocr-fix                                  # high-confidence fixes
/ocr-fix --include-low-confidence         # everything ocr proposed
/ocr-fix --dry-run                        # show the plan, write nothing
/ocr-fix --path src/auth --scan           # fix from a full-file scan
/ocr-loop --max-rounds 4
/ocr-loop --path src --mode scan
```

A fix is applied only when the finding has both `existing_code` and
`suggestion_code`, the block matches exactly once (or unambiguously near the
reported line), and the path stays inside the workspace. Everything else is
reported as skipped with a reason—never guessed.

The loop fingerprints findings by path + category + normalised content, so line
shifts do not look like new issues. Each round reports findings, fixes applied,
resolved and newly introduced findings. After the last applied batch it runs a
verification review and reports `verified clean` or the regressions.

```mermaid
flowchart TD
  start(["round 1 to maxRounds<br/>default 3, hard cap 5"]) --> review["review or scan"]
  review --> diff["diffFindings against the previous round<br/>fingerprint: path + category + normalised content"]
  diff --> fix["applyFixes<br/>high confidence, or all with includeLowConfidence"]
  fix --> decision{"loopDecision"}
  decision -->|nothing left| clean["stopped: clean"]
  decision -->|nothing fixable| unfixable["stopped: no fixable findings"]
  decision -->|round = maxRounds| capped["stopped: max rounds reached"]
  decision -->|otherwise| start
  clean --> verify{"did the last round apply a fix?"}
  unfixable --> verify
  capped --> verify
  verify -->|yes| check["verification review"]
  check --> verdict["verified clean, remaining, or newly introduced"]
  verify -->|no| report["per-round report"]
```

### Config

```bash
/ocr-config                      # redacted view of ~/.opencodereview/config.json
/ocr-config --reveal             # show secrets
/ocr-config test                 # ocr llm test
/ocr-config set provider anthropic
/ocr-config set model claude-opus-4-6
/ocr-config set providers.anthropic.api_key "$ANTHROPIC_API_KEY"
/ocr-config unset providers.anthropic.url
```

Writes go through `ocr config set|unset`, so ocr stays the owner of its config
format. `show` is read-only and redacts `api_key`/`token`/`secret`/`auth_header`.

### Rules

```bash
/ocr-rules check src/auth/session.ts src/db/client.ts
/ocr-rules scaffold                       # ./.opencodereview/rule.json
/ocr-rules scaffold --scope global        # ~/.opencodereview/rule.json
/ocr-rules scaffold --overwrite
```

Precedence: `--rule` → `./.opencodereview/rule.json` →
`~/.opencodereview/rule.json` → built-in system rules.

### Viewer

```bash
/ocr-viewer
/ocr-viewer --addr localhost:3000
/ocr-viewer --open always
/ocr-viewer --stop
```

`ocr viewer` is a long-running server, so it is spawned detached (the one place
we do not use `pi.exec`). It has no idle timeout of its own, so the launch is
tracked: a second `/ocr-viewer` for the same address returns the viewer that is
already running instead of leaking another one, `--stop` ends it, and quitting pi
stops the viewers this session started. The command returns the URL, PID and log
path.

### PR / MR

```bash
/ocr-pr 1234
/ocr-pr https://github.com/org/repo/pull/1234
/ocr-pr 1234 --post
```

1. Detects `gh` then `glab`.
2. Resolves the PR/MR title, body, base and head refs.
3. Fetches the head into `refs/ocr/<tool>-<number>`.
4. Runs ocr with `--from origin/<base> --to refs/ocr/…` and the PR title/body as
   `--background`.
5. Formats findings as line-anchored comments.
6. With `--post`, shows a confirmation dialog; only then posts.

For GitHub, posting uses `gh api …/pulls/<n>/reviews` with inline comments. For
GitLab, posting uses `glab mr note` with the formatted review body (see
Limitations).

## Tools

| Tool           | Purpose                                                     |
| -------------- | ----------------------------------------------------------- |
| `ocr_review`   | Review workspace / range / commit; `preview` for a dry run. |
| `ocr_delegate` | Deterministic context + review packet for pi's model.       |
| `ocr_scan`     | Whole-file scan with path scoping.                          |
| `ocr_fix`      | Apply proposed replacements; report skipped findings.       |
| `ocr_loop`     | Fix-and-re-review with verification.                        |
| `ocr_viewer`   | Start or stop the WebUI and return the URL.                 |
| `ocr_config`   | Inspect/change config, test connectivity.                   |
| `ocr_rules`    | Effective rules / scaffold a rule file.                     |
| `ocr_pr`       | PR/MR review and confirmed posting.                         |

All tools return `{ content, details, isError }`; `details` carries structured
findings, command arrays, session ids and output paths for follow-up turns.

### Interactive findings navigator

Commands accept `--interactive` (tools accept `interactive: true`). It opens a
pi TUI selector grouped by severity/file/line:

- inspect a finding (severity, category, reasoning, current/suggested code)
- show the surrounding code with line numbers
- pre-fill the editor with `path:line`
- fix that finding, or all fixable findings, after a confirmation

## Flag reference

Review and fix/loop scope:

| Flag                                                 | Meaning                                                   |
| ---------------------------------------------------- | --------------------------------------------------------- |
| `--from`, `--to`                                     | Ref range; ocr uses the merge-base.                       |
| `-c`, `--commit`                                     | Single commit vs its parent. Cannot combine with from/to. |
| `-b`, `--background`                                 | Business/requirement context.                             |
| `-B`, `--background-file`                            | Context from a file.                                      |
| `--repo`                                             | Repository root.                                          |
| `--concurrency`                                      | Parallel subtasks, 1–64.                                  |
| `--max-git-procs`                                    | Concurrent git subprocesses, 1–256.                       |
| `--timeout`                                          | ocr run budget in minutes.                                |
| `--effort low\|medium\|high`                         | Review depth (review/loop only).                          |
| `--model`, `--provider`                              | Per-run override.                                         |
| `--exclude`                                          | Comma-separated gitignore-style excludes.                 |
| `--resume <id>`                                      | Resume an interrupted session.                            |
| `--rule <file>`                                      | Rule file (highest precedence).                           |
| `--output <file>`                                    | Keep the full JSON result.                                |
| `--confidence high\|all`                             | Finding filter; default `high`.                           |
| `--all`                                              | Same as `--confidence all`.                               |
| `--interactive`                                      | Open the findings navigator.                              |
| `--analysis`                                         | Behaviour/impact/maintainer analysis (review).            |
| `--preview`                                          | File list only; no LLM call.                              |
| `--max-tokens`, `--max-tokens-budget`, `--max-tools` | Budgets.                                                  |
| `--no-filter`                                        | Disable ocr's file filtering (review).                    |
| `--progress off\|phases\|detail`                     | Live progress; `detail` adds tools. Default `phases`.     |

Scan adds `--path`, `--batch none|by-language|by-directory`, `--no-plan`, `--no-dedup`, `--no-summary`. Fix adds
`--path`, `--scan`, `--dry-run`, `--include-low-confidence`. Loop adds
`--max-rounds` (1–5, default 3), `--no-stop-on-clean`, `--mode review|scan`.

## Behaviour guarantees

- Non-zero exits, timeouts and signals become readable errors; a truncated run
  says so and shows the session id (`--resume`).
- Missing `ocr` produces an install hint; commands ask before installing.
- git < 2.41 is refused with the detected version.
- JSON is always written via `--output` to a temp file, then read; a missing
  file falls back to stdout.
- Findings without a machine-applicable suggestion are never auto-fixed.
- Config secrets are redacted unless `--reveal` is passed.
- PR comments are never posted without a confirmation dialog.

## Development

Dependencies are installed with pnpm; Vite+ (`vp`) formats, lints, typechecks and tests.

```bash
pnpm install            # install dependencies
vp run typecheck        # tsc --noEmit
vp check                # oxfmt + oxlint
vp check --fix          # auto-fix formatting and lint
vp test                 # Vitest; unit + real deterministic ocr integration
vp run check            # typecheck, format, lint and test — the gate
```

Tests:

- `tests/args.test.ts` — argument construction, injection rejection, git gating
- `tests/parse.test.ts` — real ocr JSON shape, session ids, previews, filtering
- `tests/rules.test.ts` — rule merging, scaffolding, config redaction
- `tests/fix.test.ts` — block location (CRLF/ambiguity), apply/skip/dry-run
- `tests/loop.test.ts` — fingerprints, resolved/introduced, termination
- `tests/spawn.test.ts` — stream caps, CRLF stderr lines, exit drain
- `tests/progress.test.ts` — ANSI stripping, `[ocr]` status parsing, coalescing
- `tests/errors.test.ts` — missing binary, non-zero exits, output-file handling
- `tests/load.test.ts` — fake-pi registration and schema surface
- `tests/tool.test.ts` — tools executed end-to-end with a fake host + real ocr
- `tests/integration.test.ts` — real `ocr review --preview`, delegate, rules

LLM-dependent checks skip themselves when `ocr llm test` fails (for example an
expired local key); deterministic tests always run.

## Limitations

- `ocr 1.14.x` does not accept `--effort` on `scan`; the flag is rejected rather
  than silently ignored.
- GitLab posting is a single MR note with line references; inline discussion
  positions via the GitLab API are not implemented.
- `ocr viewer` is detached; in a sandbox without localhost access the URL is
  still returned and the log path is shown.
- Session id recovery relies on ocr's printed `--resume` hint, its JSON
  `session_id`, or any UUID in the output.
- The interactive navigator uses pi's built-in dialogs and widget APIs, not a
  custom pi-tui component; "jump to line" pre-fills the editor with `path:line`
  because pi has no direct file/line navigation API.
