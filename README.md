# omp-hivemind

An [oh-my-pi](https://omp.sh) (`omp`) plugin for working across several repositories at once. `/fleet` turns the omp session in one repository into an **orchestrator** that runs an omp **worker** in each of the others.

Suppose `infra` deploys `web`, `api` and `audio`. From `infra` you ask for a feature that spans two of them. The orchestrator reads both repositories, delegates each part to the worker that owns the code, and checks the results. Every worker uses its own repository's settings, `AGENTS.md` and default model.

## Who can do what

|                               | Orchestrator     | Worker                       |
| ----------------------------- | ---------------- | ---------------------------- |
| Change its own repository     | yes              | yes                          |
| Read the other repositories   | yes              | yes                          |
| Change the other repositories | no, it delegates | no, it asks the orchestrator |
| Ask and answer questions      | yes              | yes                          |
| Delegate work and set rules   | yes              | no                           |

Conversations between workers are mirrored to the orchestrator, which can step in at any time.

## Install

You need omp; the plugin is developed and tested against 19.8.6. It is not on npm yet, so install it from a clone:

```sh
git clone https://github.com/dark1zinn/hivemind.git
omp plugin link ./hivemind
```

Check it with `omp plugin list`. Workers load the plugin too, so it must be installed for your user rather than for a single project.

## Quick start

Start `omp` in the repository that should orchestrate, then run:

```text
/fleet add ../api
/fleet add ../web
/fleet up
```

The first `add` asks where to keep the symlinks and how git should treat them. After that, chat as usual:

> Add a `/health` endpoint to api and show its status in the web footer.

The orchestrator does work on its own repository itself and delegates the rest. Delegating to a stopped worker starts it, so `/fleet up` is optional. The next time you open omp in this repository, the session becomes the orchestrator again.

If a second omp session opens in the same repository, it stays passive: it cannot manage the fleet, but the linked repositories remain read-only for it.

## Commands

`/fleet` without arguments opens a menu.

| Command                                                                | What it does                                                 |
| ---------------------------------------------------------------------- | ------------------------------------------------------------ |
| `/fleet add <path> [name]`                                             | Link a repository. The name defaults to its directory name.  |
| `/fleet remove <name>`                                                 | Stop the worker and remove the link. The repository is kept. |
| `/fleet up [--fresh] [--preset <name>] [names…]`                       | Start workers. `--fresh` starts new sessions.                |
| `/fleet down [names…]`                                                 | Stop workers.                                                |
| `/fleet status`                                                        | Show every worker. Also works inside a worker.               |
| `/fleet focus <name>`                                                  | Go to a tmux worker, or say where to find an inline one.     |
| `/fleet model <name\|all> [<spec>\|preset:<name>\|default] [thinking]` | Switch the model of running workers.                         |
| `/fleet launch <inline\|terminal>`                                     | Choose where workers run.                                    |
| `/fleet observe <wake\|silent>`                                        | Choose how worker conversations reach the orchestrator.      |
| `/fleet git <exclude\|gitignore\|track>`                               | Choose how git treats the config and links.                  |
| `/fleet dir <path>`                                                    | Move the symlink directory.                                  |

You can also ask the orchestrator in plain language to switch a model, set a standing rule or step into a conversation.

## Where workers run

- **`inline`** (default): workers run in the background and appear next to your subagents. Open one in the Agent Hub to watch it or chat with it. Its approval prompts appear in the orchestrator's terminal. Inline workers stop when the orchestrator quits.
- **`terminal`**: each worker is a full interactive omp in its own multiplexer window. These workers keep running when the orchestrator quits, and reconnect when it returns. Without a multiplexer, they open in a detached tmux session.

Terminal mode has been tested in tmux. Zellij, Herdr, cmux and Orca are supported in code but untested.

A worker resumes its previous session when it starts again, in either mode. Use `/fleet up --fresh` to start over.

## Models

A worker starts on its repository's default model, unless it resumes a session that already saved another one. You can change it at three levels:

- **One task:** ask the orchestrator to delegate it with a given model or preset. The worker switches back afterwards.
- **A running worker:** `/fleet model api anthropic/claude-opus-5-5 high`, or `/fleet model api default` to go back.
- **From launch:** `/fleet up --fresh --preset <name> api`.

Switching a running worker to a preset applies only the preset's default model and thinking level, because omp has no plugin API for the other roles. Launching with `--preset` hands the whole preset to omp.

## Configuration

The fleet is stored in `.omp/hivemind.json`:

| Key          | Default           | Meaning                                                                                                                    |
| ------------ | ----------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `linkDir`    | `".omp/hivemind"` | Symlink directory, inside the repository.                                                                                  |
| `launch`     | `"inline"`        | `inline` or `terminal`.                                                                                                    |
| `placement`  | `"window"`        | `window` or `pane`, for terminal workers.                                                                                  |
| `observe`    | `"wake"`          | `wake` starts an orchestrator turn when workers talk, which uses tokens. `silent` saves the messages for your next prompt. |
| `ompCommand` | `"omp"`           | Executable used to start workers.                                                                                          |
| `git`        | `"exclude"`       | `exclude` hides the files through `.git/info/exclude`, `gitignore` through `.gitignore`, and `track` lets you commit them. |
| `rules`      | `[]`              | Standing rules for every worker.                                                                                           |
| `members`    | `[]`              | Linked repositories: `name`, `path` relative to this repository, and their own `rules`.                                    |

To share a fleet, run `/fleet git track` and commit `.omp/hivemind.json` and the symlink directory. Paths are relative, so collaborators need the same directory layout. Session ids live in `.omp/hivemind.state.json`, which always stays local.

`ompCommand` is executed when a worker starts, so check it before using a fleet config you got from someone else.

## Limits

- **The read-only rule is a guard rail, not a sandbox.** File edits are checked by path. Shell commands that touch another repository may only use known read-only programs, but the check cannot see paths built at run time, such as through variables or wildcards. Your user account still has write access to every repository.
- While inline workers are running, omp shows "Waiting for N background jobs". You can keep typing, and Esc dismisses it.
- The orchestrator and its workers must run on the same machine. They talk over a local unix socket.

## Development

The dev shell provides Bun 1.5, git and tmux:

```sh
direnv allow # or: nix develop
bun install
bun run verify # types, lint, format and tests
```

## License

[Apache-2.0](LICENSE)
