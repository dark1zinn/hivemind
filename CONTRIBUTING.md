# Contributing to omp-hivemind

Bug reports and pull requests are welcome. For a larger change, open an issue first so we can agree on the approach.

## Dev setup

With [Nix](https://nixos.org), the dev shell provides Bun 1.5, git and tmux:

```sh
direnv allow # or: nix develop
bun install
```

Without Nix, install Bun 1.5.0 and git yourself, plus tmux if you work on terminal mode. Node is not needed.

Run every check before you push:

```sh
bun run verify
```

It runs four steps, which you can also run one at a time:

| Command           | Checks     | To fix                                |
| ----------------- | ---------- | ------------------------------------- |
| `bun check`       | Types      |                                       |
| `bun lint`        | Lint rules | `bun lint --fix`                      |
| `bun fmt --check` | Formatting | `bun fmt`                             |
| `bun test`        | Tests      | One file: `bun test test/hub.test.ts` |

### Try your changes in omp

```sh
omp plugin link .
```

omp now loads the plugin from your checkout. Restart omp to pick up later changes. Use throwaway repositories for this, because workers can edit files and run commands in the repositories you link.

## Code layout

| Path                 | Contents                                                             |
| -------------------- | -------------------------------------------------------------------- |
| `src/index.ts`       | Entry point: registers the tools, the command and the event handlers |
| `src/command.ts`     | The `/fleet` command                                                 |
| `src/config.ts`      | `.omp/hivemind.json` and the local state file                        |
| `src/guard/`         | Blocks writes to other repositories                                  |
| `src/hub/`           | Messages between sessions over a unix socket                         |
| `src/orchestrator/`  | The orchestrator session: starting workers, delegating, its tools    |
| `src/worker/`        | The worker session: its task queue, reports and tools                |
| `src/inline/`        | Workers that run in the background                                   |
| `src/preferences.ts` | The settings that omp shows under `/settings`                        |
| `src/ui/`            | Worker list, status badge, workers hub and message cards             |

Three rules keep the code testable and safe:

- **Import omp for its types only** (`import type`). At run time, use the API that omp passes to the plugin. This lets the tests run without omp. The only exceptions are the dynamic imports in `src/models.ts`, `src/preferences.ts` and `src/ui/badge.ts`, and `src/ui/workers-hub.tsx`, which is itself loaded on use.
- **Keep the settings in sync.** `omp.settings` in `package.json` draws the page and `src/preferences.ts` reads the values; a test compares the two.
- **Add a test for every change to `src/guard/`.** Cover what must be blocked and what must still be allowed.

## Commits

Use [Conventional Commits](https://www.conventionalcommits.org), with a short body that says what changed:

```text
fix(hub): keep queued messages when a worker reconnects

- Flush the queue only after the worker has been accepted.
```

| Type                       | Use it for                                      |
| -------------------------- | ----------------------------------------------- |
| `feat`                     | New behavior for users                          |
| `fix`                      | A bug fix                                       |
| `docs`                     | Documentation only                              |
| `refactor`, `perf`, `test` | Code changes that add no feature and fix no bug |
| `build`, `ci`              | Dependencies, the dev shell or the workflow     |
| `chore`                    | Everything else, including releases             |

The scope is optional. Mark a breaking change with `!`, as in `feat!: rename the config file`.

Commit subjects become the public release notes, so write them for someone who uses the plugin.

## Pull requests

GitHub Actions runs `bun run verify` on every pull request, and the `verify` check must pass before merging. If this is your first contribution, a maintainer has to approve the run before it starts.

## Releases

Maintainers release by pushing a version tag. Versions follow [semantic versioning](https://semver.org); before 1.0, a breaking change raises the minor version.

1. Set the new version in `package.json`.
2. Commit it as `chore: release v0.2.0`. Keep that wording, because it leaves the commit out of the release notes.
3. Tag the commit and push both:

   ```sh
   git tag -a v0.2.0 -m "v0.2.0"
   git push origin main v0.2.0
   ```

The [workflow](.github/workflows/ci.yml) then runs three jobs, each only if the one before it passed:

1. **verify** runs all the checks.
2. **publish** makes sure the tag matches `package.json`, then publishes to npm.
3. **release** creates the GitHub release, listing the commits since the previous tag.

The publish job uses npm [trusted publishing](https://docs.npmjs.com/trusted-publishers), so there is no token to manage. npm only accepts releases from a workflow file named `ci.yml`; if you rename it, register the new name with npm.

Prerelease versions such as `0.2.0-beta.1` are not supported yet: npm needs an explicit dist-tag for them, and the workflow does not set one.

### When a release fails

- **For a temporary problem**, such as a network error, re-run the failed jobs from the Actions page.
- **If the code or the version is wrong and npm does not have the version yet**, delete the tag, fix the problem and tag again:

  ```sh
  git tag -d v0.2.0
  git push origin --delete v0.2.0
  ```

- **If npm already has the version**, release a new one. npm never accepts the same version twice.
