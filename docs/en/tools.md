# Tools, Watches, and Hooks

English | [简体中文](../zh/tools.md)

## `nix_build`

Runs `nix build` or `nix-build` with live progress reporting in the UI.

### Parameters

`installables` selects flake mode (`nix build`); `file`, `expr`, and `attrs` select non-flake mode (`nix-build`). The two modes cannot be combined, and `file` and `expr` are mutually exclusive.

| Parameter      | Type       | Description                                                                                                                                                                                       |
| -------------- | ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `installables` | `string[]` | Flake installables, e.g. `[".#foo"]` or `["nixpkgs#hello"]`. Defaults to `["."]`.                                                                                                                 |
| `file`         | `string`   | Path to a `.nix` file. Defaults to `./default.nix` when only `attrs` is provided.                                                                                                                 |
| `expr`         | `string`   | Nix expression passed to `nix-build -E`.                                                                                                                                                          |
| `attrs`        | `string[]` | Attribute paths passed to `nix-build -A`.                                                                                                                                                         |
| `extraArgs`    | `string[]` | Extra CLI flags, e.g. `["--impure", "--keep-going", "-j", "4"]`.                                                                                                                                  |
| `outLink`      | `string`   | Result symlink path (`--out-link <path>`). No symlink is created by default (`--no-link` / `--no-out-link`).                                                                                      |
| `dryRun`       | `boolean`  | Passes `--dry-run` and previews planned derivations, rebuild frontier, session `.drv` causal diffs, top-level dependencies, fetch count, and rough historical duration estimate without building. |
| `background`   | `boolean`  | Starts the build asynchronously and returns a job ID immediately (e.g. `nix-1`).                                                                                                                  |

### Behavior and Output

- **Invocation**: Appends `--log-format internal-json -v` (plus `--json` for `nix build`) and saves raw stderr to `<tmpdir>/pi-nix-build/<timestamp>-<pid>.log`.
- **Success**: Returns elapsed time, built and fetched counts, and output store paths. With `dryRun: true`, returns the planned derivation count, rebuild frontier (bottom-most planned derivations whose `inputDrvs` have no planned dependencies, together with how many downstream derivations each cascades), minimal causal `.drv` diffs (`env`, `inputSrcs`, `inputDrvs`, builder/args/outputs) against earlier matching `.drv` paths seen in the same session, top-level dependency tree (from `.drv` inputs), planned fetch count, and a rough duration estimate from median historical build times.
- **Failure**: Returns status counts (built, fetched, failed, blocked by failed dependencies, unbuilt; omitted when nothing was built or fetched), fixed-output hash mismatches (`drv`, `specified`, `got`), structured one-line root-cause hints for common Nix errors (such as untracked flake files, sandbox network blocks, pure-eval restrictions, daemon/remote-store connection errors, store/SQLite locks, IFD/experimental feature restrictions, platform/feature mismatches, unfree packages, and disk-full errors), failed derivations with phase, remote host, a log excerpt (or Nix's error text if no build log was emitted), and local `.drv` derivation context from `nix derivation show` (system, non-default builder, dependency names, patches, and active phase script or `buildCommand`; also shown in expanded tool results), and evaluation or non-derivation errors. The first 3 failed derivations are shown in full; the rest are listed by path. See [Failure excerpts](#failure-excerpts).
- **Codemode scripts**: The call resolves to `{ status, job?, summary, outputs, planned, failed, hashMismatches }`. `summary` is the text described above. A failed build also resolves, with `status: "failed"`; invalid arguments reject.

### Failure Excerpts

- **Excerpt**: The full builder log is scanned for the first error line, such as a compiler `file:line: error:`, `error[E…]`, `CMake Error`, `configure: error:`, a missing `pkg-config` package, a Python traceback, or a failing test. The excerpt shows 3 lines before it, 20 after, and the last 10 lines of the log, with line numbers. Without an error line, it shows the last 30 lines. Runs of identical lines are folded and lines over 300 characters are cut.
- **Repeated failures**: Failures are remembered per derivation name for the session. When the same `.drv` fails again with the same error, the result says nothing that goes into the build changed and shows only the error line. When the `.drv` changed but the error is the same, it says the change did not fix it. When the same `.drv` fails with a different error, it says the build may be nondeterministic.
- **Log files**: Each failed derivation's full log is saved as plain text (`<timestamp>-<pid>-<hash>-<name>.log`) next to the raw `@nix` `internal-json` log for the detail view. The model reads more with `nix_log`.
- **Hash mismatches**: In a git repository, `git grep` (tracked and untracked files) looks for the specified hash in SRI, nix32, and hex form. An all-zero hash is searched for only in `.nix` files, together with placeholders such as `lib.fakeHash` and empty `hash = ""` attributes. Each match is listed with `file:line` and the line before and after replacing the hash with the one Nix got, up to 5 matches. When nothing matches, the result says so.
- **Cancellation**: On `AbortSignal` or pi shutdown, sends `SIGINT` so Nix stops active builds and closes daemon connections, escalating to `SIGKILL` after 5 seconds.

## `nix_check`

Runs `nix flake check` with live progress reporting, dependency tree, failure diagnostics, and background execution.

### Parameters

| Parameter    | Type       | Description                                                                                 |
| ------------ | ---------- | ------------------------------------------------------------------------------------------- |
| `flake`      | `string`   | Flake URL to check, e.g. `"."` or `"github:owner/repo"`. Defaults to `"."`.                 |
| `noBuild`    | `boolean`  | Passes `--no-build` to verify flake evaluation without building checks.                     |
| `allSystems` | `boolean`  | Passes `--all-systems` to check outputs for all systems.                                    |
| `outLink`    | `string`   | Prefix for check result symlinks (`--out-link <path>`). No symlinks are created by default. |
| `extraArgs`  | `string[]` | Extra CLI flags, e.g. `["--keep-going", "--impure", "-j", "4"]`.                            |
| `background` | `boolean`  | Starts the check asynchronously and returns a job ID immediately (e.g. `nix-1`).            |

### Behavior and Output

- **Invocation**: Runs `nix flake check <flake> [--no-build] [--all-systems] [--out-link <path> --print-out-paths] [extraArgs...]` with `--log-format internal-json -v` and saves raw stderr to `<tmpdir>/pi-nix-build/<timestamp>-<pid>.log`.
- **Success**: Returns elapsed time plus built and fetched counts (and output store paths if `outLink` is set or `--print-out-paths` is passed in `extraArgs`).
- **Failure**: Returns status counts, fixed-output hash mismatches, structured root-cause hints for common Nix errors, failed derivations with [log excerpts](#failure-excerpts) and repeat notes, local `.drv` derivation context, and any evaluation errors (including alongside failed checks under `--keep-going`).
- **Cancellation** and **codemode scripts**: Same as `nix_build`.

## `nix_eval`

Evaluates a Nix value with `nix eval` or `nix-instantiate --eval` and returns it, as JSON by default.

### Parameters

`installable` selects flake mode (`nix eval`); `file`, `expr`, and `attrs` select non-flake mode (`nix-instantiate --eval`). One mode is required and the two cannot be combined. `file` and `expr` are mutually exclusive. `apply` and `format: "raw"` require `installable`.

| Parameter     | Type                       | Description                                                                                                                 |
| ------------- | -------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `installable` | `string`                   | One flake installable, e.g. `"nixpkgs#hello.version"`. `nix eval` takes only one.                                           |
| `file`        | `string`                   | Path to a `.nix` file. Defaults to `./default.nix` when only `attrs` is provided.                                           |
| `expr`        | `string`                   | Nix expression passed to `nix-instantiate -E`.                                                                              |
| `attrs`       | `string[]`                 | Attribute paths passed to `nix-instantiate -A`. Each value is printed on its own line.                                      |
| `apply`       | `string`                   | Function applied to the value (`--apply`), e.g. `"builtins.attrNames"`.                                                     |
| `format`      | `"json" \| "raw" \| "nix"` | `json` (default) prints JSON, with derivations as their output paths. `raw` prints a string as is. `nix` prints Nix syntax. |
| `extraArgs`   | `string[]`                 | Extra CLI flags, e.g. `["--impure"]`.                                                                                       |

### Behavior and Output

- **Invocation**: Runs `nix eval <installable> [--json | --raw] [--apply <fn>]` or `nix-instantiate --eval --strict --read-write-mode [--json]`. `--strict` evaluates nested values in full; without it they print as `<CODE>` or fail to convert to JSON. `--read-write-mode` lets import from derivation (IFD) write its `.drv` files; the read-only store that `--eval` opens rejects them. Logging flags and the stderr log file are the same as for `nix_build`.
- **Success**: Returns the value as Nix printed it. A value over 50 KB or 2000 lines is cut, and the full value is saved next to the log as `<timestamp>-<pid>.out`. A multi-line value keeps its first lines up to that limit; a value on one line, such as JSON, keeps only its first 2000 characters.
- **Failure**: Returns the same summary as `nix_build`: Nix's error with its trace and failed IFD builds with their log excerpts.
- **Codemode scripts**: The call resolves to the whole value: parsed JSON by default, a string with `raw` or `nix`, and an array when `attrs` has several paths. A failed evaluation rejects.
- **Progress**: The tool row shows the number of evaluated files. The progress widget appears only once evaluation fetches a source or builds or downloads a store path.
- **Cancellation**: Same as `nix_build`. There is no background mode; run long IFD builds with `nix_build`.

## `nix_log`

Reads one derivation's build log.

### Parameters

| Parameter    | Type       | Description                                                                                                                                    |
| ------------ | ---------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `drv`        | `string?`  | Drv path, name, or unique substring from this session; or a store path or installable for `nix log`. Defaults to the latest failed derivation. |
| `pattern`    | `string?`  | Returns only matching lines. Literal unless `regex` is set.                                                                                    |
| `regex`      | `boolean?` | `pattern` is a regular expression.                                                                                                             |
| `ignoreCase` | `boolean?` | Case-insensitive `pattern`.                                                                                                                    |
| `context`    | `integer?` | Lines around each match (`0`–`20`, default `0`).                                                                                               |
| `offset`     | `integer?` | 1-based start line.                                                                                                                            |
| `limit`      | `integer?` | Maximum lines or matches (`1`–`2000`, default `100`). Without `offset`, counts from the end.                                                   |

### Behavior and Output

- **Sources**: Searches the last 30 runs of `nix_build`, `nix_check`, and `nix_eval` in this session, foreground and background, newest first, while they run or after they end. If none matches and `drv` is a store path or installable, runs `nix log`.
- **Default**: Without `pattern`, `offset`, or `limit`, returns the same [excerpt](#failure-excerpts) as a failed build result.
- **Line numbers**: Excerpts, line ranges, and matches share one numbering, so an excerpt line can be read again with `offset`.
- **Bounds**: Output is limited to 50 KB. A cut result reports the `offset` to continue from.

## `nix_jobs`

Inspects and controls background `nix_build` and `nix_check` runs. Build logs are read with `nix_log`.

### Actions

| Action   | Parameters                                              | Behavior                                                                                                                                                                                                                                                |
| -------- | ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `list`   | —                                                       | Lists all session jobs with ID, state, elapsed time, command, and progress summary.                                                                                                                                                                     |
| `status` | `job`                                                   | Returns elapsed time, progress summary, active derivations (elapsed time, phase, host), failed derivations, active watches, and exit notification levels.                                                                                               |
| `drv`    | `job`, optional `drv`, `pattern`, `regex`, `ignoreCase` | Reads one derivation via `nix derivation show` and returns its system, builder, outputs, inputs, and non-empty `env` / `structuredAttrs` entries (active phase first). When `pattern` is set, searches all `env` and `structuredAttrs` entries instead. |
| `wait`   | `job`, optional `timeoutSeconds` (default `300`)        | Blocks until the job completes or times out. When a job ends during `wait`, the result returns directly to the caller without starting a separate turn.                                                                                                 |
| `update` | `job`, optional `watches`, optional `notify`            | Modifies watches (`mode`: `"append" \| "replace" \| "remove" \| "clear"`, `items`, `indexes`) or exit notification levels (`onSuccess`, `onFailure`) on a running job.                                                                                  |
| `stop`   | `job`                                                   | Interrupts the build and waits up to 15 seconds for termination.                                                                                                                                                                                        |

### Watches

Each job accepts up to **20** watches via `nix_jobs` `update`. Every watch supports an optional `on` attention level. Where `match` is accepted, it performs a literal substring match by default and supports `regex: true`.

| Event        | Fields                       | Trigger                                                                                                                                                    |
| ------------ | ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `drv_failed` | `match?`, `regex?`           | Once per failed derivation (useful with `--keep-going`), with the [log excerpt](#failure-excerpts) while the job runs. `match` filters by derivation name. |
| `drv_built`  | `match?`, `regex?`           | Once per completed derivation. `match` filters by derivation name.                                                                                         |
| `stalled`    | `minutes`                    | No Nix output or progress for `minutes`; resets automatically once activity resumes.                                                                       |
| `every`      | `minutes`                    | Periodic progress report every `minutes`.                                                                                                                  |
| `after`      | `minutes`                    | Once, `minutes` after the watch is added.                                                                                                                  |
| `progress`   | `percent` (`1`–`100`)        | Once when completed derivations reach `percent`% of planned builds.                                                                                        |
| `log_match`  | `match`, `regex?`, `repeat?` | Builder log line matches `match`. Fires on the first match by default; with `repeat: true`, batches up to 10 lines at most once every 10 seconds.          |

### Attention Levels

Applies to `watch.on`, `notify.onSuccess`, and `notify.onFailure`:

- `turn` (default): Delivers a `nix-job` message and wakes the agent, or injects the message into an active turn.
- `context`: Appends the `nix-job` message to conversation context without waking a turn.
- `ignore`: Discards the event. For `onFailure`, `ignore` is downgraded to `context` so failures are always recorded.

Watches triggered within the same check cycle are combined into one message; if any uses `turn`, the combined message uses `turn`. Watches that trigger as the job ends go into the finished message, one line each before the summary; if any of them uses `turn`, the finished message uses `turn`.

### `pi-processes` Integration

When [`pi-processes`](https://github.com/aliou/pi-processes) is loaded in the same session:

- Background jobs register via `processes:command:adopt` under their job ID (`nix-1`, `nix-2`, ...) and appear in `/ps`.
- Readable status changes (`building ...`, `built ...`, `... failed ...`), `<name>> <line>` builder logs, and final output store paths are written to the `/ps` output stream in place of raw `@nix` JSON records.
- `pi-processes` sends the exit turn notification, while `nix_jobs` appends the full build summary as `context` (unless `onSuccess` is `ignore`).
- `nix_jobs({ action: "stop" })` signals through `pi-processes` so `/ps` records the job as stopped rather than failed.

## Bash and Process Hook

A `tool_call` hook inspects `bash` and `process` (`action: "start"`) invocations:

- When `nix_build` is enabled, matches `nix build` or `nix-build` in **command position** (at the start of the command or after `;`, `&&`, `||`, `|`, `(`, `$(`, or a newline), optionally preceded by environment assignments (`FOO=bar`) or wrappers (`sudo`, `time`, `nice`, `command`, `env`).
- When `nix_check` is enabled, matches `nix flake check` in command position under the same rules.
- When `nix_log` is enabled, matches `nix log` and `nix-store -l` / `--read-log` in command position under the same rules.
- Ignores occurrences inside arguments (e.g. `git commit -m "run nix flake check"` or `echo nix-build`) and commands with `--help`.
- Blocks matched calls and directs the model to use `nix_build`, `nix_check`, or `nix_log` (with `background: true` when intercepted from `process start`).
- Does not intercept `nix eval` or `nix-instantiate --eval`: their output is often piped into other commands such as `jq`.
