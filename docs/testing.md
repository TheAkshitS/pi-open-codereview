# Testing

Vitest, discovered by `vp test` over the `test.include` glob in `vite.config.ts` (`tests/**/*.test.ts`). Use the built-in `vp test`, not the `test` script alias.

| File                          | Covers                                                                         |
| ----------------------------- | ------------------------------------------------------------------------------ |
| `tests/args.test.ts`          | argument construction, injection rejection, git gating                         |
| `tests/consent.test.ts`       | tool fix consent: plan/apply/decline, loop refusal                             |
| `tests/core-contract.test.ts` | ocr version contract, audience, failure kinds, redaction, cost line            |
| `tests/doctor.test.ts`        | `/ocr-setup` readiness, `/ocr-auth`, path-misroute hint                        |
| `tests/e2e-commands.test.ts`  | slash commands, `/ocr` router, SARIF/MD export, `ensureToolchain`              |
| `tests/e2e-fix-loop.test.ts`  | stateful multi-round `ocr_fix` & `ocr_loop`, `--repo`, file modes              |
| `tests/e2e-lifecycle.test.ts` | `session_shutdown` viewer cleanup on `quit` vs reuse on `reload`               |
| `tests/e2e-pi-host.test.ts`   | real `@earendil-works/pi-coding-agent` extension & skill loader                |
| `tests/e2e-pr.test.ts`        | `ocr_pr` with real git remote + fake `gh`: consent, 422 fallback               |
| `tests/e2e-streaming.test.ts` | streaming progress, `AbortSignal` cancel, `--output` preservation              |
| `tests/errors.test.ts`        | missing binary, non-zero exits, output-file handling                           |
| `tests/export.test.ts`        | SARIF/Markdown export, safe paths, navigator context, fix failures             |
| `tests/fix.test.ts`           | block location (CRLF/ambiguity), apply/skip/dry-run                            |
| `tests/flags.test.ts`         | flag tables drop nothing; documented flags reach their parameters              |
| `tests/integration.test.ts`   | argv/`--output` contract with fake `ocr`; live suites behind OCR_LIVE          |
| `tests/load.test.ts`          | fake-pi registration and schema surface                                        |
| `tests/loop.test.ts`          | fingerprints, resolved/introduced, termination                                 |
| `tests/parse.test.ts`         | real `ocr` JSON shape from fixtures, session ids, previews                     |
| `tests/post.test.ts`          | PR review posting: consent, 422 body-only fallback                             |
| `tests/progress.test.ts`      | ANSI stripping, `[ocr]` status parsing, coalescing                             |
| `tests/regressions.test.ts`   | loop flags, block ambiguity, CRLF, symlinked fixes, PR refs                    |
| `tests/report.test.ts`        | SARIF 2.1.0 and Markdown rendering                                             |
| `tests/router.test.ts`        | `/ocr` parsing, quotes, usage                                                  |
| `tests/rules.test.ts`         | rule merging, scaffolding, config redaction                                    |
| `tests/sessions.test.ts`      | session parsing, stale files, review/scan resume                               |
| `tests/spawn.test.ts`         | stream caps, CRLF stderr lines, exit drain                                     |
| `tests/tool.test.ts`          | tools end-to-end with a fake host + fake `ocr` (live viewer behind `OCR_LIVE`) |
| `tests/toolchain.test.ts`     | ocr/git version precheck and install hint                                      |
| `tests/viewer.test.ts`        | viewer start/stop with the fake viewer binary                                  |

## Offline by default

`vp test` needs no installed `ocr`, no `gh`/`glab` and no network. `tests/fake-ocr.js` is a committed executable (node shebang) that sits at the process boundary: tests set `OCR_BIN` to it, so the real `src/cli.ts` argument builder, spawn path and `--output` reader all run unchanged. The fake appends every invocation to `FAKE_OCR_ARGV_LOG` when set, so a test can assert the exact argv the process received.

The default suites never spawn the real `ocr`, `gh`/`glab` or a real viewer. The one viewer exception is `tests/viewer.test.ts`: the fake binary serves a loopback HTTP server for the `viewer` scenario, so start/stop, URL scraping, records and locks are real process-boundary work with no installed `ocr`.

Live tests use the real binary only when explicitly requested:

```bash
OCR_LIVE=1 vp test tests/integration.test.ts tests/tool.test.ts
```

Without `OCR_LIVE=1`, the live suites print a skip reason; the rest of the suite uses the fake `ocr` and needs nothing installed. LLM-dependent live tests still skip themselves when `ocr llm test` fails (for example an expired local key).

## Fake `ocr` scenarios

`FAKE_OCR_SCENARIO` selects the payload. `auto` (default) dispatches on the command:

| Scenario           | Behaviour                                                                    |
| ------------------ | ---------------------------------------------------------------------------- |
| `auto`             | `review` / `scan` / `--preview`, `delegate preview` / `rule`, rules, version |
| `review`           | writes the `review-1.14.json` payload                                        |
| `scan`             | writes the `scan-1.14.json` payload                                          |
| `preview`          | writes the `preview-1.14.json` payload                                       |
| `delegate-preview` | writes the `delegate-preview-1.14.json` payload                              |
| `delegate-rules`   | writes the `delegate-rules-1.14.json` payload                                |
| `review-1.15`      | future/minor-change shape with `findings` + camelCase summary                |
| `malformed`        | writes truncated JSON, exits 0                                               |
| `fail`             | exits 2 with stderr and a resumable session id                               |
| `viewer`           | starts a loopback HTTP server on `--addr`, prints its URL, runs until signal |

Additional env controls on `tests/fake-ocr.js`:

- `FAKE_OCR_VERSION` — override the `--version` output (default `1.14.4`).
- `FAKE_OCR_SEQUENCE_DIR` — return sequential `round-1.json`, `round-2.json`, … payloads across multi-round fix/loop calls.
- `FAKE_OCR_STREAM_PROGRESS=1` — emit ANSI-styled `[ocr]` progress lines on stderr.
- `FAKE_OCR_HOLD_MS` — sleep before exiting (for abort/timeout tests).
- `FAKE_OCR_SESSION_FILE` — JSON file returned by `ocr session list`.

PR E2E tests (`tests/e2e-pr.test.ts`) also use `tests/fake-gh.js` on `PATH` to stub `gh` without network access.

JSON goes to `--output <path>` when present and to stdout otherwise. Env changes are per test file (Vitest isolates files) and every helper restores the variables it touched, so a live suite later in the same file sees the real `OCR_BIN`.

## Fixtures

`tests/fixtures/` holds golden JSON shaped like `ocr 1.14.4` output. They are the single source for parse tests, the fake's payloads and the argv/`--output` end-to-end check:

| File                         | Shape                                         |
| ---------------------------- | --------------------------------------------- |
| `review-1.14.json`           | review findings (`comments`, snake_case)      |
| `scan-1.14.json`             | scan findings                                 |
| `preview-1.14.json`          | `review --preview` file list                  |
| `delegate-preview-1.14.json` | `delegate preview` (`reviewable_files`, mode) |
| `delegate-rules-1.14.json`   | `delegate rule` groups                        |
| `review-1.15.json`           | future shape (`findings`, camelCase summary)  |
| `malformed.json.txt`         | truncated payload for parse-error coverage    |

Use `readFixture(name)` / `fixturePath(name)` from `tests/helpers.ts` rather than inlining a payload. `tests/helpers.ts` also provides a test-only `ExecHost` backed by `node:child_process` that mirrors `pi.exec`'s shape — resolves with `{ stdout, stderr, code, killed }` and rejects on spawn errors such as `ENOENT`, exactly like the real host. Use `useFakeOcr(scenario, argvLog)` to point `OCR_BIN` at the fake and `readFakeOcrArgvLog(path)` to inspect what the process received.

## Load & packaging coverage

Three layers prove the extension loads cleanly:

- `tests/load.test.ts` (run by `vp test`) — imports the extension against a fake pi and asserts the exact sorted tool and command names plus each tool's parameter properties, so a rename or dropped tool fails the gate.
- `tests/e2e-pi-host.test.ts` (run by `vp test`) — loads `./src/index.ts` and `./skills` through the real `@earendil-works/pi-coding-agent` extension and skill loaders.
- `pnpm run test:pack` (`scripts/test-pack.mjs`, run in CI and publish) — packs the real npm tarball with `pnpm pack`, verifies the shipped file list (and that no `tests/`, `docs/`, `.github/`, or `scripts/` leaked), and loads the extracted extension and skill through pi's real loaders.
