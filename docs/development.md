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
| `src/report.ts`   | pure exporters over normalized findings: SARIF 2.1.0 and standalone Markdown. No IO, no pi types.                                                                           |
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
  index --> modes["modes.ts<br/>deterministic orchestration"]
  index --> cli["cli.ts<br/>spawns ocr"]
  index --> spawn["spawn.ts<br/>streaming exec"]
  args --> progress["progress.ts<br/>stderr to status lines"]
  actions --> modes
  actions --> ui["ui.ts<br/>presentation, TUI, fix reports"]
  actions --> report["report.ts<br/>SARIF and Markdown exporters"]
  report --> cli
  modes --> cli
  modes --> spawn
  modes --> progress
  ui --> modes
  ui --> cli
  cli --> ocr[("ocr binary")]
  subgraph shared["imported by every layer"]
    types["types.ts<br/>normalised ocr JSON"]
  end
```

Rules that keep the layering intact:

- **Registration lives only in `index.ts`.** A new tool or command means a schema/route there plus an action in `actions.ts`.
- **Every tool has a matching slash command, and both share the same action.** Do not duplicate behaviour across the two surfaces. A few user-facing commands are intentionally command-only with no `ocr_*` tool: `/ocr` (router), `/ocr-setup`, `/ocr-auth`, and `/ocr-sessions`.
- **`review` and `scan` share one flag list.** A flag both modes accept belongs in `pushRunScope` / `pushJsonOutput` in `cli.ts`, never in just one builder — the two modes must not drift apart.
- **Deterministic logic belongs in `modes.ts`**, not next to the model call. File discovery, rule resolution, diff collection and edit application are unit tested without an LLM.
- **`types.ts` mirrors `ocr`'s JSON** after normalisation, so callers never deal with snake_case/camelCase variance.

Tests have their own file: [testing.md](testing.md).

## Releasing

Two workflows, no manual version bumps in a PR:

- [release-please](../.github/workflows/release-please.yml) opens a release PR
  on every push to `main` that bumps `package.json` and `CHANGELOG.md`. Merging
  it creates the tag and the GitHub release.
- [publish](../.github/workflows/publish.yml) reruns the check gate and
  `pnpm run test:pack` on the released tag and then runs `npm publish`,
  authenticating through OIDC trusted publishing. There is no `NPM_TOKEN`
  secret to store or rotate.

Two steps happen outside the repo, once:

1. Publish `0.1.0` by hand first. npm only exposes trusted-publisher settings
   for a package that already exists on the registry.
2. On npmjs.com, open the package → Settings → Trusted publishing and add a
   GitHub Actions connection for owner `TheAkshitS`, repository
   `pi-open-codereview`, workflow `publish.yml`. A new connection must complete
   a successful publish within two days or it expires, so add it when a version
   that still needs publishing is next in line.

`RELEASE_PLEASE_TOKEN` is optional. With it (a fine-grained PAT with
`Contents: Read & write` and `Pull requests: Read & write`), the release PR is
authored by a real actor so its own CI runs, and the created GitHub Release
automatically triggers `publish.yml`. Without it, `release-please` falls back to
`GITHUB_TOKEN`, which skips PR checks and does not trigger `on: release` — so
after merging a release PR you must dispatch `publish.yml` manually
(`gh workflow run publish.yml -f tag=vX.Y.Z`).
