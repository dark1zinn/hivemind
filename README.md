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

You need omp; the plugin is developed and tested against 19.8.6.

```sh
omp plugin install omp-hivemind
```

Check it with `omp plugin list`. Workers load the plugin too, so it must be installed for your user rather than for a single project.

## Quick start

Start `omp` in the repository that should orchestrate, then run:

```text
/fleet add ../api
/fleet add ../web
```

The first `add` asks where to keep the symlinks and how git should treat them. After that, chat as usual:

> Add a `/health` endpoint to api and show its status in the web footer.

The orchestrator does work on its own repository itself and delegates the rest. It starts each worker when there is something for it to do, and puts it to sleep afterwards. The next time you open omp in this repository, the session becomes the orchestrator again.

If a second omp session opens in the same repository, it stays passive: it cannot manage the fleet, but the linked repositories remain read-only for it.

## Workers on demand

A worker only runs while it is needed. It starts when the orchestrator delegates to it, when someone sends it a message, or when you wake it. The orchestrator puts it to sleep once its work is done and checked.

Each repository has **one worker with one session**. A sleeping worker keeps that session, so it continues with everything it knew, even after you restart omp. Use `/fleet up --fresh` to start over.

You can see the workers in three places:

- **The status bar** shows how many are awake, as `⬡ 2/5`, to the left of the subagents badge.
- **The list above the input** shows what each one is doing. `/fleet list compact` reduces it to one line, and `/fleet list hidden` removes it.
- **The workers hub**, on `Alt+H`, covers the whole screen. Workers are separate from omp's subagents, so they do not appear in the Agent Hub.

In the workers hub:

| Key     | What it does                                                                                          |
| ------- | ----------------------------------------------------------------------------------------------------- |
| `Enter` | Open a worker's conversation, also while it sleeps. Type to chat with it; a sleeping worker wakes up. |
| `w`     | Wake the worker.                                                                                      |
| `s`     | Put it to sleep. A busy worker asks for a second `s`.                                                 |
| `f`     | Go to its terminal window, in terminal mode.                                                          |
| `c`     | Switch the list above the input between full, compact and hidden.                                     |

While omp asks you a question, `Alt+H` hides that question instead, as it does without the plugin.

## Commands

`/fleet` without arguments opens a menu.

| Command                                                                | What it does                                                 |
| ---------------------------------------------------------------------- | ------------------------------------------------------------ |
| `/fleet add <path> [name]`                                             | Link a repository. The name defaults to its directory name.  |
| `/fleet remove <name>`                                                 | Stop the worker and remove the link. The repository is kept. |
| `/fleet hub`                                                           | Open the workers hub, like `Alt+H`.                          |
| `/fleet up [--fresh] [--preset <name>] [names…]`                       | Start workers. `--fresh` starts new sessions.                |
| `/fleet down [names…]`                                                 | Stop workers, even busy ones.                                |
| `/fleet status`                                                        | Show every worker. Also works inside a worker.               |
| `/fleet focus <name>`                                                  | Go to the tmux window of a terminal worker.                  |
| `/fleet model <name\|all> [<spec>\|preset:<name>\|default] [thinking]` | Switch the model of running workers.                         |
| `/fleet list <full\|compact\|hidden>`                                  | Change the worker list above the input.                      |
| `/fleet launch <inline\|terminal\|default>`                            | Choose where this fleet's workers run.                       |
| `/fleet observe <wake\|silent\|default>`                               | Choose how worker conversations reach the orchestrator.      |
| `/fleet git <exclude\|gitignore\|track>`                               | Choose how git treats the config and links.                  |
| `/fleet dir <path>`                                                    | Move the symlink directory.                                  |

You can also ask the orchestrator in plain language to wake or stop a worker, switch a model, set a standing rule or step into a conversation.

## Where workers run

- **`inline`** (default): workers run in the background. Watch them and chat with them in the workers hub. Their approval prompts appear in the orchestrator's terminal. Inline workers stop when the orchestrator quits.
- **`terminal`**: each worker is a full interactive omp in its own multiplexer window. These workers keep running when the orchestrator quits, and reconnect when it returns. Without a multiplexer, they open in a detached tmux session.

Terminal mode has been tested in tmux. Zellij, Herdr, cmux and Orca are supported in code but untested.

## Models

A worker starts on its repository's default model, unless it resumes a session that already saved another one. You can change it at three levels:

- **One task:** ask the orchestrator to delegate it with a given model or preset. The worker switches back afterwards.
- **A running worker:** `/fleet model api anthropic/claude-opus-5-5 high`, or `/fleet model api default` to go back.
- **From launch:** `/fleet up --fresh --preset <name> api`.

Switching a running worker to a preset applies only the preset's default model and thinking level, because omp has no plugin API for the other roles. Launching with `--preset` hands the whole preset to omp.

## Settings

Open `/settings` in omp, go to **Plugins** and select `omp-hivemind`. Changes apply to a running orchestrator within a few seconds; `launch`, `placement` and `ompCommand` take effect the next time a worker starts.

| Setting       | Default  | Meaning                                                                                                                    |
| ------------- | -------- | -------------------------------------------------------------------------------------------------------------------------- |
| `workerList`  | `full`   | List above the input: `full`, `compact` or `hidden`.                                                                       |
| `statusBadge` | `true`   | Show how many workers are awake in the status bar.                                                                         |
| `observe`     | `wake`   | `wake` starts an orchestrator turn when workers talk, which uses tokens. `silent` saves the messages for your next prompt. |
| `launch`      | `inline` | `inline` or `terminal`.                                                                                                    |
| `placement`   | `window` | `window` or `pane`, for terminal workers.                                                                                  |
| `ompCommand`  | `omp`    | Executable used to start workers.                                                                                          |

These apply to all your fleets. One fleet can differ in `observe` and `launch` with the `/fleet` commands of the same name; `default` makes it follow your settings again.

## Fleet configuration

The fleet is stored in `.omp/hivemind.json`:

| Key         | Default           | Meaning                                                                                                                    |
| ----------- | ----------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `linkDir`   | `".omp/hivemind"` | Symlink directory, inside the repository.                                                                                  |
| `git`       | `"exclude"`       | `exclude` hides the files through `.git/info/exclude`, `gitignore` through `.gitignore`, and `track` lets you commit them. |
| `rules`     | `[]`              | Standing rules for every worker.                                                                                           |
| `members`   | `[]`              | Linked repositories: `name`, `path` relative to this repository, and their own `rules`.                                    |
| `overrides` | `{}`              | `observe`, `launch`, `placement` or `ompCommand`, where this fleet differs from your settings.                             |

To share a fleet, run `/fleet git track` and commit `.omp/hivemind.json` and the symlink directory. Paths are relative, so collaborators need the same directory layout. Session ids live in `.omp/hivemind.state.json`, which always stays local.

`overrides.ompCommand` is executed when a worker starts, so check it before using a fleet config you got from someone else.

## Limits

- **The read-only rule is a guard rail, not a sandbox.** File edits are checked by path. Shell commands that touch another repository may only use known read-only programs, but the check cannot see paths built at run time, such as through variables or wildcards. Your user account still has write access to every repository.
- The orchestrator and its workers must run on the same machine. They talk over a local unix socket.

## Development

See [CONTRIBUTING.md](CONTRIBUTING.md) for the dev setup, commit conventions and release process.

## License

[Apache-2.0](LICENSE)
