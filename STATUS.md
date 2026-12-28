# Project status

A snapshot taken by hand on 2026-12-28 (macOS, Bun 1.4.0). The live state of `main` is the CI badge in the README.

- **Typecheck:** passes (main and web).
- **Tests:** 6,466 pass, 0 fail, 4 skipped, in 457 files.
- **Not run for this snapshot:** the coverage check, the Playwright screenshots, and Linux (CI covers Linux).

## Open

- The scheduled `channels-health` workflow was turned off by GitHub on 2026-12-22, after 60 days without activity in the
  repo. Turn it on again under Actions → channels-health → Enable workflow.

## How to re-check

```sh
bun install --frozen-lockfile   # first: without the packages, hundreds of tests fail with "Cannot find package"
bun run typecheck
bun run test                    # allows 20 s per test, as CI does; plain `bun test` allows 5 s, too short for some
```
