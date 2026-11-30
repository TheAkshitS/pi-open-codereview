# Toolchain

Dependencies, lockfile and workspace all belong to **pnpm** (`pnpm-lock.yaml`, `pnpm-workspace.yaml`). Format, lint, types, tests and task running go through the Vite+ CLI `vp`. Node is pinned to `.node-version` and `.nvmrc` (`26.13.1`) for development, while `engines.node` requires `>=22.19.0` — pi's minimum, so the extension installs on the oldest Node pi itself supports. CI gates the floor (`22.19.0`) and `26`; Vite+ itself supports `^22.18`, `^24.11` and `>=26`, so odd-numbered Node lines are not a supported toolchain even though `engines` does not exclude them.

## `vp check` is not `vp run check`

`vp <name>` runs a Vite+ built-in command. `vp run <name>` runs the `package.json` script of that name. Scripts cannot shadow built-ins, and this repo is exactly the case where they diverge:

| You type           | What runs                | Effect                                             |
| ------------------ | ------------------------ | -------------------------------------------------- |
| `vp check`         | built-in                 | `oxfmt` + `oxlint` only. **No typecheck.**         |
| `vp check --fix`   | built-in                 | same, auto-fixing                                  |
| `vp run check`     | `package.json` → `check` | the full gate; `package.json` owns its composition |
| `vp run typecheck` | `tsc --noEmit`           | types only                                         |

A green `vp check` says nothing about types. Use `vp run check`.

## Commands

| Command                       | Purpose                                        |
| ----------------------------- | ---------------------------------------------- |
| `pnpm install`                | install dependencies                           |
| `vp check` / `vp check --fix` | format + lint / auto-fix                       |
| `vp run typecheck`            | `tsc --noEmit`                                 |
| `vp test`                     | Vitest over `tests/**/*.test.ts`               |
| `pnpm run test:pack`          | pack tarball, verify shipped files, load in pi |
| `vp run check`                | full gate — the one that matters               |

The gate's exact step order lives in `package.json`; do not restate it in docs, it drifts.

`vp check`, `vp check --fix` and `vp test` are built-ins, so the `lint`, `fmt` and `test` scripts are only aliases for them. Prefer the built-in form.

## Running TypeScript files

Use `vpx <file>`; never add `tsx` or `ts-node`:

```bash
vpx path/to/file.ts                 # run one TypeScript file
vpx --watch path/to/file.ts         # instead of `tsx watch`
vp node app.js                      # plain Node.js, no TS transforms
```

`vpx` handles enums, decorators, JSX and tsconfig `paths`.

## Git hooks

`.vite-hooks/pre-commit` runs `vp staged`, which applies the staged-file commands from `vite.config.ts`:

```ts
staged: { "*": "vp check --fix" },
```

Commits are auto-formatted and linted, but **not** typechecked or tested. Run `vp run check` yourself before pushing.

A fresh clone has no dispatcher yet: run `vp config` once to generate `.vite-hooks/_` and set `core.hooksPath`. `vp hooks status` shows whether hooks are actually active; `VP_GIT_HOOKS=0` opts a clone out.

## When the toolchain itself misbehaves

- `vp toolchain` — versions and relationships in the active Vite+ release; add a tool name (`vp toolchain vite`) to select part of the graph.
- `vp why <package>` — package-manager dependency graph.
- `vp env doctor` — include its output when asking for help about setup, runtime or package-manager behaviour.

Vite+ docs: `node_modules/vite-plus/docs` or <https://viteplus.dev/guide/>
