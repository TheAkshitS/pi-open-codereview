# pi-open-codereview

pi extension exposing [Open Code Review](https://open-codereview.ai/) (`ocr`) as pi tools, `/ocr*` commands, and a bundled `open-code-review` skill.

**Package manager:** pnpm (version pinned by `packageManager` in `package.json`).

## Validate

```bash
vp run check
```

`vp <name>` runs a Vite+ built-in; `vp run <name>` runs the `package.json` script. They diverge here: `vp check` alone is format + lint only and does **not** typecheck, so it never proves a change. `package.json` owns the composition of `check`. Commit hooks only format and lint — running the gate before you push is on you.

## Deeper docs

| File                                       | Read it when                                              |
| ------------------------------------------ | --------------------------------------------------------- |
| [docs/toolchain.md](docs/toolchain.md)     | running anything, or confused by `vp` / `vpx` / pnpm      |
| [docs/development.md](docs/development.md) | adding a tool, command, or test; deciding where code goes |
| [docs/testing.md](docs/testing.md)         | writing, updating, or debugging tests                     |
| [docs/invariants.md](docs/invariants.md)   | touching args, output, config, fixes, or PR posting       |
