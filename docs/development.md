# Development

## Source layout

| File              | Owns                                                                                                                                                                        |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/index.ts`    | pi extension entry point: registers tools, commands and the `/ocr` router. The only file that calls `pi.registerTool` / `pi.registerCommand`.                               |
| `src/cli.ts`      | safe CLI layer for the `ocr` binary: structured argument arrays, spawning, JSON captured via `--output`.                                                                    |
| `src/args.ts`     | dependency-free parser turning `/ocr*` command text into typed flags.                                                                                                       |
| `src/actions.ts`  | actions shared by tools and slash commands. Returns ready-to-show text plus machine-readable details; performs no registration.                                             |
| `src/modes.ts`    | the high-level workflows: review, scan, delegate, fix, loop, rules, config, viewer, PR.                                                                                     |
| `src/ui.ts`       | presentation and interactive TUI helpers, all through `ctx.ui` (`select` / `confirm` / `notify` / `status` / `widget`) so no custom pi-tui component is needed.             |
| `src/spawn.ts`    | streaming `child_process` exec behind `pi.exec`'s `stream` variant: capped buffers, per-line stderr callback, and an exit-drain grace so inherited pipes cannot hang a run. |
| `src/progress.ts` | turns ocr's `[ocr] …` stderr progress into throttled, one-line status text for `--progress off\|phases\|detail`.                                                            |
| `src/types.ts`    | shared domain types, normalised from `ocr`'s JSON.                                                                                                                          |

Dependencies point one way: entry → action → orchestration → CLI. Nothing
imports back up, which is why a tool call and its slash command cannot drift
apart.

```mermaid
flowchart TD
  index["index.ts<br/>pi entry: tools, commands, /ocr router"] --> args["args.ts<br/>command text to typed flags"]
  index --> actions["actions.ts<br/>shared actions"]
  index --> cli["cli.ts<br/>spawns ocr"]
  index --> spawn["spawn.ts<br/>streaming exec"]
  actions --> modes["modes.ts<br/>deterministic orchestration"]
  actions --> ui["ui.ts<br/>presentation, TUI, fix reports"]
  modes --> cli
  modes --> spawn
  modes --> progress["progress.ts<br/>stderr to status lines"]
  ui --> modes
  ui --> cli
  cli --> ocr[("ocr binary")]
  subgraph shared["imported by every layer"]
    types["types.ts<br/>normalised ocr JSON"]
  end
```

Rules that keep the layering intact:

- **Registration lives only in `index.ts`.** A new tool or command means a schema/route there plus an action in `actions.ts`.
- **Every tool has a matching slash command, and both share the same action.** Do not duplicate behaviour across the two surfaces.
- **Deterministic logic belongs in `modes.ts`**, not next to the model call. File discovery, rule resolution, diff collection and edit application are unit tested without an LLM.
- **`types.ts` mirrors `ocr`'s JSON** after normalisation, so callers never deal with snake_case/camelCase variance.

Tests have their own file: [testing.md](testing.md).
