# Testing

Vitest, discovered by `vp test` over the `test.include` glob in `vite.config.ts` (`tests/**/*.test.ts`). Use the built-in `vp test`, not the `test` script alias.

| File                        | Covers                                                  |
| --------------------------- | ------------------------------------------------------- |
| `tests/args.test.ts`        | argument construction, injection rejection, git gating  |
| `tests/parse.test.ts`       | real `ocr` JSON shape, session ids, previews, filtering |
| `tests/rules.test.ts`       | rule merging, scaffolding, config redaction             |
| `tests/fix.test.ts`         | block location (CRLF/ambiguity), apply/skip/dry-run     |
| `tests/loop.test.ts`        | fingerprints, resolved/introduced, termination          |
| `tests/errors.test.ts`      | missing binary, non-zero exits, output-file handling    |
| `tests/spawn.test.ts`       | stream caps, CRLF stderr lines, exit drain              |
| `tests/progress.test.ts`    | ANSI stripping, `[ocr]` status parsing, coalescing      |
| `tests/load.test.ts`        | fake-pi registration and schema surface                 |
| `tests/tool.test.ts`        | tools executed end-to-end with a fake host + real `ocr` |
| `tests/integration.test.ts` | real `ocr review --preview`, delegate, rules            |

`tests/helpers.ts` provides a test-only `ExecHost` backed by `node:child_process` that mirrors `pi.exec`'s shape — resolves with `{ stdout, stderr, code, killed }` and rejects on spawn errors such as `ENOENT`, exactly like the real host. Use it rather than spawning `ocr` yourself.

LLM-dependent tests skip themselves when `ocr llm test` fails (for example an expired local key). Deterministic tests always run, so a red deterministic test is never an environment excuse.

## Load coverage

`tests/load.test.ts` is the only load check, and `vp test` runs it. It imports the extension against a fake pi and asserts the exact sorted tool and command names plus each tool's parameter properties, so a rename or a dropped tool fails the gate.
