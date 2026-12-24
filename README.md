# Agent Workspaces

Give each coding agent a local Git worktree, app port, Postgres instance, and preview URL.

Git worktrees separate the code. They don't stop two agents from fighting over port 3000 or migrating the same database. `aw` gives every worktree its own of each.

![Creating two workspaces with aw. Each gets its own branch, folder and port, and both apps run at once.](docs/demo.gif)

The recording has Postgres turned off. With it on, each workspace also gets its own database port:

```console
$ aw create checkout --start && aw create search --start
$ aw list
NAME                 APP        APP PORT   DB PORT   BRANCH
checkout             running    3100       55432     aw/checkout
search               running    3101       55433     aw/search
```

It's a Node.js CLI for macOS and Linux with no npm dependencies. It supports a foreground Node app plus Postgres 17, or no database at all. This is an early version.

## Quick start

Requirements: Node.js 22+, Git, and Docker with Compose for database-enabled workspaces. Start Docker before running `aw up`.

From this directory, install the local CLI:

```sh
npm link
aw --help
aw doctor
```

You can also run it without installing anything:

```sh
node bin/aw.js --help
```

Inside an existing Git repository with at least one commit:

```sh
aw init
# Review .agent-workspaces.json and set the foreground app command if needed.
aw create checkout
aw exec checkout -- npm install
aw up checkout

aw create search
aw exec search -- npm install
aw up search

aw list
```

Each workspace starts from a committed Git revision. Uncommitted changes, existing `node_modules`, and local `.env` files are not copied. Dependency installation is explicit; use your repository's package manager and lockfile, e.g. `npm ci` or `pnpm install --frozen-lockfile`.

Open the printed preview URLs. Give each agent the worktree path printed by `aw path <name>` and have it run commands through `aw exec`, or load the environment in its terminal:

```sh
cd "$(aw path checkout)"
eval "$(aw env checkout)"
```

`aw env` clears common inherited PostgreSQL variables before exporting workspace settings. It includes the local database password. Avoid pasting its output into tickets or public logs. Run it only against your own trusted local state. `aw env checkout --json` returns the workspace values only; callers merging those values into an environment must clear old connection settings themselves.

## Try the included application

The example uses only Node's built-in HTTP module and shows the active workspace and assigned ports. It does not query Postgres; the opt-in Docker test covers actual database isolation.

```sh
cp -R examples/node-app /tmp/aw-demo
cd /tmp/aw-demo
git init
git add .
git commit -m "Create demo application"
aw init
aw create first --start
aw create second --start
aw list
```

Use `aw init --no-db` for a demo that does not need Docker. Git must have a name and email configured before the commit.

## Commands

| Command | What it does |
| --- | --- |
| `aw init` | Writes project configuration; infers `dev` or `start` from package.json. |
| `aw init --no-db -- node server.js` | Configures an explicit command and disables Postgres. |
| `aw create feature` | Creates branch `aw/feature`, a worktree, and runtime configuration. |
| `aw create feature --base main` | Starts from a specified committed ref. Defaults to the main worktree's HEAD. |
| `aw create feature --port 3200 --db-port 55450` | Reserves explicit ports, refusing occupied or already reserved ports. |
| `aw create feature --offline` | Prepares Git/configuration without probing host ports or starting anything. |
| `aw create feature --start` | Creates and starts the environment; dependencies must already be available. |
| `aw up feature` | Starts Postgres, waits for database health, starts the app, and waits for its TCP port. |
| `aw stop feature` | Stops the managed app and Postgres, preserving the worktree and database volume. |
| `aw list --json` | Shows workspaces, reserved ports, and whether managed app processes are running. |
| `aw status feature --json` | Adds live app readiness, database status, and the last exit. |
| `aw exec feature -- npm run migrate` | Executes a command in that worktree using its environment. |
| `aw path feature` | Prints the worktree directory. |
| `aw env feature` | Prints shell exports, including local database credentials. |
| `aw logs feature --lines 100` | Prints recent app output. |
| `aw remove feature --yes` | Deletes the clean worktree and its database volume; keeps the branch. |
| `aw remove feature --yes --force` | Also permits discarding uncommitted and untracked worktree files. |
| `aw doctor --json` | Checks Node, Git, Docker Compose, and Docker daemon access. |

Commands can run from the main repository or any of its worktrees. They use the main worktree's project configuration. `aw exec` does not automatically start the database.

## Configuration

```json
{
  "version": 1,
  "workspaceDirectory": "../my-app.workspaces",
  "app": {
    "command": ["npm", "run", "dev"],
    "readyTimeoutSeconds": 30
  },
  "database": {
    "enabled": true
  },
  "ports": {
    "appStart": 3100,
    "databaseStart": 55432
  }
}
```

`workspaceDirectory` is resolved relative to the main worktree. The default puts managed worktrees in a sibling directory. Configuration is copied into workspace metadata at creation; editing project configuration affects newly created workspaces.

The app receives `PORT`, `HOST=127.0.0.1`, `AW_WORKSPACE`, and `AW_WORKTREE`. Database-enabled workspaces also receive `DATABASE_URL`, `PGHOST`, `PGPORT`, `PGUSER`, `PGPASSWORD`, `PGDATABASE`, and `PGSSLMODE=disable`. Common inherited PostgreSQL connection variables are cleared first. Applications that load or override their own credentials remain responsible for their actual connections.

The command is an argument array and is executed without an implicit shell. To start a Vite app, which needs explicit port arguments, an intentional shell command is one option:

```json
{
  "command": ["sh", "-c", "exec npm run dev -- --host \"$HOST\" --port \"$PORT\" --strictPort"],
  "readyTimeoutSeconds": 30
}
```

Keep the application in the foreground. Avoid commands that daemonize themselves. Readiness currently means the managed process is alive and something is listening on its assigned TCP port; this is not an application-specific HTTP health check.

## State and lifecycle

- Private metadata, generated Compose files, credentials, and logs live under `~/.local/state/agent-workspaces/repos/<repository-id>/<workspace>`. `AW_HOME` overrides this root.
- Runtime directories are created with mode 0700; credential-bearing files use 0600. Credentials are random and differ between workspaces. `list`, `status`, and creation output omit them.
- A global mutation lock and registry reserve distinct ports across repositories using the same `AW_HOME`. Another application's port allocations can still race with a stopped workspace; startup rechecks app availability and Docker checks its published database port.
- Each database has a separate Compose project and named volume. Postgres binds to localhost. The first start may download `postgres:17-alpine`.
- Each app has a supervisor with authenticated file-based control. Stop requests go to that supervisor, which signals its own child process group and allows five seconds for graceful shutdown before forcing termination. It also handles wrappers that exit before their children. The CLI never kills a PID read from an old state file.
- App output is appended to `app.log`; log rotation is not implemented yet.
- `stop` preserves database data. `remove --yes` permanently deletes the workspace database volume. There is no automatic backup.
- Git branches are deliberately retained after removal. Review, merge, and delete them with normal Git commands. Reusing the same workspace name requires resolving its retained `aw/<name>` branch first.
- A failed start keeps the worktree and any started database for diagnosis. Inspect `status` and `logs`, then retry `up` or use `stop`.

This is development-state isolation, not a security sandbox. App and agent commands run as your local user and retain that user's filesystem and network access. Trust the repository and its configured command. Docker isolates the Postgres process only.

## Restricted sessions

If your terminal or agent sandbox denies local listeners, normal creation reports that restriction instead of scanning thousands of ports. You can still prepare a workspace with:

```sh
aw create feature --offline
```

Offline mode only reserves ports in the local registry; it cannot detect other host applications. Run `aw up feature` from a terminal with local listener and Docker access. This tool does not alter system permissions or Docker settings.

## Tests

There are no npm dependencies to install.

```sh
npm run check
npm test
npm run test:docker
```

The standard suite uses real temporary Git repositories and background Node processes. It tests branch retention, dirty-worktree protection, environment isolation, port reservations, concurrent creation, subprocess exits, and Compose cleanup scoping. Compose lifecycle assertions use a fake Docker executable and do not prove database behavior.

HTTP end-to-end tests automatically skip with an explicit reason if the host prohibits local TCP listeners. The real database test is opt-in; it starts two Postgres containers, checks data isolation, verifies persistence across stop/start, and confirms that deleting one workspace leaves the other usable. It requires a working Docker daemon, local listeners, and access to the Postgres image.

## Current scope

The MVP provides local CLI orchestration. It has no desktop dashboard, hosted service, Redis provisioning, production-data cloning, port forwarding, automatic dependency installation, or automatic merge. The supported database starts empty; run your application's migrations and development seed commands with `aw exec`.

## License

MIT
