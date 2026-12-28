# Developing

## Layout

| Path | What it is |
|---|---|
| `src/` | Main CLI (`tcode`): agent, gateway, providers, tools, config, UI |
| `src/index.ts` | Entry point |
| `web/` | Dashboard (Vite + React) served on 127.0.0.1:4317 |
| `test/` | End-to-end tests (`e2e/`) |
| `test/` + `src/**/*.test.ts` | Unit/UI tests |
| `docs/` | User docs (see below) |
| `scripts/` | Build/eval/release/install helpers |
| `eval/` | Harness lab / eval tooling |
| `coverage/` | Coverage reports |
| `.github/workflows/` | CI, releases, harness lab |

## Common commands

```sh
bun install          # install deps
bun run dev          # run the CLI from source
bun run test         # full test suite (slow; plain `bun test` has a 5 s limit per test, too short for some)
bun run typecheck    # tsc, main + web
bun run build        # single binary → dist/tcode
bun run dev:web      # dashboard only
bun run build:web    # dashboard build
```

## Health

See [STATUS.md](../STATUS.md) for the current build/test/typecheck snapshot and known issues.

## Testing

- Unit/UI tests live next to the source (`*.test.ts`) and under `test/`.
- End-to-end tests live in `test/e2e/` and build the binary; they are the slowest and the group most often implicated in failures.
- CI: `.github/workflows/ci.yml`.

## Contributing

See [CONTRIBUTING.md](../CONTRIBUTING.md).
