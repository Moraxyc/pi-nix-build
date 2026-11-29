# 工具、监听与拦截钩子

[English](../en/tools.md) | 简体中文

## `nix_build`

执行 `nix build` 或 `nix-build`，并在界面中实时显示构建进度。

### 参数说明

`installables` 对应 Flake 模式（`nix build`）；`file`、`expr`、`attrs` 对应非 Flake 模式（`nix-build`）。两种模式不可混用，`file` 与 `expr` 互斥，`notify` 仅在 `background: true` 时有效。

| 参数           | 类型       | 说明                                                                                                                                            |
| -------------- | ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `installables` | `string[]` | Flake 目标列表，如 `[".#foo"]`、`["nixpkgs#hello"]`；默认为 `["."]`。                                                                           |
| `file`         | `string`   | `.nix` 文件路径；仅提供 `attrs` 时默认为 `./default.nix`。                                                                                      |
| `expr`         | `string`   | 传给 `nix-build -E` 的 Nix 表达式。                                                                                                             |
| `attrs`        | `string[]` | 传给 `nix-build -A` 的属性路径列表。                                                                                                            |
| `extraArgs`    | `string[]` | 附加的命令行参数，如 `["--impure", "--keep-going", "-j", "4"]`。                                                                                |
| `outLink`      | `string`   | 结果符号链接路径（`--out-link <path>`）；默认不创建（`--no-link` / `--no-out-link`）。                                                          |
| `dryRun`       | `boolean`  | 传入 `--dry-run`，不实际构建，直接返回待构建推导数、重编前沿与会话级 `.drv` 最小因果 Diff、顶层依赖树、待下载路径数及基于历史中位数的预估耗时。 |
| `background`   | `boolean`  | 为 `true` 时异步启动构建并立即返回任务 ID（如 `nix-1`）。                                                                                       |
| `notify`       | `object`   | 后台通知配置：`{ onSuccess?, onFailure?, watches? }`。                                                                                          |

### 执行行为与返回值

- **命令调用**：自动附加 `--log-format internal-json -v`（`nix build` 额外附加 `--json`），并将原始 stderr 写入 `<tmpdir>/pi-nix-build/<timestamp>-<pid>.log`。
- **构建成功**：返回总耗时、构建与下载数量以及输出 Store 路径。启用 `dryRun: true` 时，返回待构建推导数量、重编前沿（自身待编且所有 `inputDrvs` 均不在待编集合内的底层根源推导及其级联拖累的下游数量）、与当前会话此前记录的同目标/同包名 `.drv` 路径比对得出的最小因果差异（`env`、`inputSrcs`、`inputDrvs`、`builder`/`args`/`outputs` 等）、顶层依赖树（由 `.drv` 输入推导）、待下载路径数，以及基于历史构建耗时中位数的粗略预估耗时。
- **构建失败**：返回状态计数（已构建、已下载、失败、阻塞、未构建；无任何构建或下载时省略）、固定输出推导（fixed-output derivation）的哈希不匹配详情（`drv`、`specified`、`got`）、高频 Nix 错误的一行结构化根因提示（如 Flake 未 `git add` 文件、沙盒联网受阻、pure eval 限制、daemon/远程 Store 连接异常、Store/SQLite 锁异常、IFD/实验特性未启用、平台或特性不匹配、unfree 包及磁盘空间不足）、各失败推导的阶段、远程主机、日志摘录（无构建日志时返回 Nix 报错文本）、通过 `nix derivation show` 提炼的本地推导上下文（目标平台、非默认 builder、依赖名清单、patches 及当前阶段脚本或 `buildCommand`，并在展开视图中渲染），以及求值或非推导级错误。前 3 个失败推导完整展示，其余只列出路径。详见[失败摘录](#失败摘录)。

### 失败摘录

- **摘录**：在完整构建日志中查找第一条错误行，例如编译器的 `file:line: error:`、`error[E…]`、`CMake Error`、`configure: error:`、缺失的 `pkg-config` 包、Python traceback 或失败的测试。摘录包含该行之前 3 行、之后 20 行和日志最后 10 行，并带行号。找不到错误行时展示最后 30 行。连续相同的行会折叠，超过 300 字符的行会截断。
- **重复失败**：会话内按推导名记录失败。同一 `.drv` 以相同错误再次失败时，结果说明构建输入没有变化，只给出错误行。`.drv` 变了但错误相同时，说明这次修改没有修复问题。同一 `.drv` 出现不同错误时，提示构建可能不确定。
- **日志文件**：每个失败推导的完整日志以纯文本（`<timestamp>-<pid>-<hash>-<name>.log`）保存在原始 `@nix` `internal-json` 日志旁，供详情视图使用。模型通过 `nix_log` 读取更多内容。
- **Hash 不匹配**：在 git 仓库中用 `git grep`（包括已跟踪和未跟踪的文件）按 SRI、nix32 和 hex 三种写法查找声明的 hash。全零 hash 只在 `.nix` 文件中查找，同时查找 `lib.fakeHash` 之类的占位符和空的 `hash = ""`。每处匹配都列出 `file:line`，以及把 hash 换成 Nix 实际得到的值前后的那一行，最多 5 处。找不到时会明确说明。
- **取消与退出**：收到 `AbortSignal` 或 pi 退出时发送 `SIGINT`，通知 Nix 终止构建并关闭 daemon 连接；5 秒后仍未退出则发送 `SIGKILL`。

## `nix_check`

执行 `nix flake check`，复用完整的实时进度组件、依赖树、失败诊断与后台监听能力。

### 参数说明

`notify` 仅在 `background: true` 时有效。

| 参数         | 类型       | 说明                                                                  |
| ------------ | ---------- | --------------------------------------------------------------------- |
| `flake`      | `string`   | 要检查的 Flake URL，如 `"."` 或 `"github:owner/repo"`；默认为 `"."`。 |
| `noBuild`    | `boolean`  | 传入 `--no-build`，仅校验 Flake 求值而不构建检查项。                  |
| `allSystems` | `boolean`  | 传入 `--all-systems`，检查所有系统的 Flake 输出。                     |
| `outLink`    | `string`   | 检查结果符号链接前缀（`--out-link <path>`）；默认不创建符号链接。     |
| `extraArgs`  | `string[]` | 附加的命令行参数，如 `["--keep-going", "--impure", "-j", "4"]`。      |
| `background` | `boolean`  | 为 `true` 时异步启动检查并立即返回任务 ID（如 `nix-1`）。             |
| `notify`     | `object`   | 后台通知配置：`{ onSuccess?, onFailure?, watches? }`。                |

### 执行行为与返回值

- **命令调用**：执行 `nix flake check <flake> [--no-build] [--all-systems] [--out-link <path>] [extraArgs...]`，自动附加 `--log-format internal-json -v`，并将原始 stderr 写入 `<tmpdir>/pi-nix-build/<timestamp>-<pid>.log`。
- **检查通过**：返回总耗时与构建/下载计数（若在 `extraArgs` 中传入 `--print-out-paths`，同时返回输出 Store 路径）。
- **检查失败**：返回状态计数、固定输出哈希不匹配详情、高频 Nix 错误的结构化根因提示、失败推导的[日志摘录](#失败摘录)与重复失败说明、本地 `.drv` 推导上下文，以及所有求值错误（包含 `--keep-going` 下与构建失败并存的求值错误）。
- **取消与退出**：与 `nix_build` 相同。

## `nix_eval`

通过 `nix eval` 或 `nix-instantiate --eval` 对 Nix 值求值并返回结果，默认输出 JSON。

### 参数说明

`installable` 对应 Flake 模式（`nix eval`）；`file`、`expr`、`attrs` 对应非 Flake 模式（`nix-instantiate --eval`）。必须指定其中一种模式，两种模式不可混用，`file` 与 `expr` 互斥，`apply` 与 `format: "raw"` 仅支持 `installable`。

| 参数          | 类型                       | 说明                                                                                           |
| ------------- | -------------------------- | ---------------------------------------------------------------------------------------------- |
| `installable` | `string`                   | 单个 Flake 目标，如 `"nixpkgs#hello.version"`；`nix eval` 只接受一个。                         |
| `file`        | `string`                   | `.nix` 文件路径；仅提供 `attrs` 时默认为 `./default.nix`。                                     |
| `expr`        | `string`                   | 传给 `nix-instantiate -E` 的 Nix 表达式。                                                      |
| `attrs`       | `string[]`                 | 传给 `nix-instantiate -A` 的属性路径列表；每个值单独输出一行。                                 |
| `apply`       | `string`                   | 作用于求值结果的函数（`--apply`），如 `"builtins.attrNames"`。                                 |
| `format`      | `"json" \| "raw" \| "nix"` | `json`（默认）输出 JSON，推导输出为其 output 路径；`raw` 原样输出字符串；`nix` 输出 Nix 语法。 |
| `extraArgs`   | `string[]`                 | 附加的命令行参数，如 `["--impure"]`。                                                          |

### 执行行为与返回值

- **命令调用**：执行 `nix eval <installable> [--json | --raw] [--apply <fn>]` 或 `nix-instantiate --eval --strict --read-write-mode [--json]`。`--strict` 完整求值嵌套值，否则嵌套值显示为 `<CODE>` 或无法转为 JSON；`--read-write-mode` 允许 IFD（import from derivation）写入 `.drv` 文件，`--eval` 默认打开的只读 Store 会拒绝写入。日志参数与 stderr 日志文件与 `nix_build` 相同。
- **求值成功**：按 Nix 的输出原样返回结果。超过 50 KB 或 2000 行时截断，完整结果保存在日志旁的 `<timestamp>-<pid>.out`。多行结果保留不超过该上限的开头若干行；单行结果（如 JSON）只保留前 2000 个字符。
- **求值失败**：返回与 `nix_build` 相同的摘要：带调用栈的 Nix 报错，以及失败的 IFD 构建及其日志摘录。
- **进度展示**：工具行显示已求值的文件数；仅当求值过程中获取源码、构建或下载 Store 路径时才显示进度组件。
- **取消与退出**：与 `nix_build` 相同。不支持后台模式；耗时较长的 IFD 构建请改用 `nix_build`。

## `nix_log`

读取单个推导的构建日志。

### 参数

| 参数         | 类型       | 说明                                                                                                                |
| ------------ | ---------- | ------------------------------------------------------------------------------------------------------------------- |
| `drv`        | `string?`  | 本会话中的 drv 路径、推导名或唯一子串；也可以是交给 `nix log` 的 Store 路径或 installable。默认取最近一个失败推导。 |
| `pattern`    | `string?`  | 只返回匹配的行。默认按字面匹配，设置 `regex` 后按正则匹配。                                                         |
| `regex`      | `boolean?` | `pattern` 为正则表达式。                                                                                            |
| `ignoreCase` | `boolean?` | `pattern` 忽略大小写。                                                                                              |
| `context`    | `integer?` | 每个匹配前后的行数（`0`–`20`，默认 `0`）。                                                                          |
| `offset`     | `integer?` | 起始行号，从 1 开始。                                                                                               |
| `limit`      | `integer?` | 最多返回的行数或匹配数（`1`–`2000`，默认 `100`）。不带 `offset` 时从末尾算起。                                      |

### 行为与输出

- **来源**：按从新到旧查找本会话最近 30 次 `nix_build`、`nix_check` 和 `nix_eval` 运行，包括前台和后台，运行中或结束后均可读取。找不到且 `drv` 是 Store 路径或 installable 时，调用 `nix log`。
- **默认**：不带 `pattern`、`offset` 和 `limit` 时，返回与失败构建结果相同的[摘录](#失败摘录)。
- **行号**：摘录、行范围和匹配结果使用同一套行号，可以用 `offset` 重新读取摘录中的某一行。
- **上限**：输出不超过 50 KB。被截断时会给出继续读取用的 `offset`。

## `nix_jobs`

查看与控制由 `nix_build` 或 `nix_check` 启动的后台任务。构建日志用 `nix_log` 读取。

### 操作列表

| 操作 (`action`) | 参数                                                | 说明                                                                                                                                                                                                        |
| --------------- | --------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `list`          | 无                                                  | 列出当前会话中所有任务的 ID、状态、已用时间、命令与进度摘要。                                                                                                                                               |
| `status`        | `job`                                               | 返回任务的已用时间、进度摘要、运行中推导（耗时、阶段、主机）、已失败推导、当前监听及退出通知级别。                                                                                                          |
| `drv`           | `job`，可选 `drv`、`pattern`、`regex`、`ignoreCase` | 通过 `nix derivation show` 读取单个推导，返回目标平台、builder、outputs、输入依赖及全部非空 `env` / `structuredAttrs` 属性（优先突出当前阶段）；传入 `pattern` 时检索全部 `env` 与 `structuredAttrs` 属性。 |
| `wait`          | `job`，可选 `timeoutSeconds`（默认 `300`）          | 阻塞等待任务结束或超时。等待期间任务结束时，结果直接返回给调用方，不触发额外回合。                                                                                                                          |
| `update`        | `job`，可选 `watches`、`notify`                     | 修改运行中任务的监听规则（`mode`: `"append" \| "replace" \| "remove" \| "clear"`、`items`、`indexes`）或退出通知级别（`onSuccess`、`onFailure`）。                                                          |
| `stop`          | `job`                                               | 中断构建，并最多等待 15 秒确认进程退出。                                                                                                                                                                    |

### 监听事件 (`watches`)

每个任务最多配置 **20** 条监听规则（通过 `notify.watches` 或 `nix_jobs` `update`）。所有事件均支持可选的 `on` 通知级别；支持 `match` 的事件默认执行字面子串匹配，传入 `regex: true` 时按正则表达式匹配。

| 事件 (`event`) | 附加字段                     | 触发条件                                                                                                              |
| -------------- | ---------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `drv_failed`   | `match?`, `regex?`           | 单个推导构建失败时触发（适用于 `--keep-going`），任务运行中附带[日志摘录](#失败摘录)。`match` 按推导名过滤。          |
| `drv_built`    | `match?`, `regex?`           | 单个推导构建完成时触发。`match` 按推导名过滤。                                                                        |
| `stalled`      | `minutes`                    | Nix 在 `minutes` 分钟内无输出或进展时触发；恢复活动后自动重置。                                                       |
| `every`        | `minutes`                    | 每隔 `minutes` 分钟发送一次进度报告。                                                                                 |
| `after`        | `minutes`                    | 添加监听经过 `minutes` 分钟后触发一次。                                                                               |
| `progress`     | `percent`（`1`–`100`）       | 已完成推导数达到计划总数的 `percent`% 时触发一次。                                                                    |
| `log_match`    | `match`, `regex?`, `repeat?` | 构建日志行命中 `match` 时触发。默认仅首次命中触发；设置 `repeat: true` 后每 10 秒最多批量上报一次（每批最多 10 行）。 |

### 通知级别

适用于 `watch.on`、`notify.onSuccess` 与 `notify.onFailure`：

- `turn`（默认）：投递 `nix-job` 消息并唤醒 Agent，或在当前执行中的回合插入消息。
- `context`：将 `nix-job` 消息写入对话上下文，不触发新回合。
- `ignore`：丢弃该事件。`onFailure` 设为 `ignore` 时自动降级为 `context`，避免遗漏失败通知。

同一检查周期内触发的多条监听合并为一条消息；其中任意一条为 `turn` 时，整批消息以 `turn` 级别投递。任务结束时触发的监听并入结束消息，排在摘要之前，每条只保留一行；其中任意一条为 `turn` 时，结束消息以 `turn` 级别投递。

### 与 `pi-processes` 的集成

当会话中同时加载了 [`pi-processes`](https://github.com/aliou/pi-processes) 时：

- 后台任务通过 `processes:command:adopt` 以任务 ID（`nix-1`、`nix-2` 等）注册至 `/ps`。
- 向 `/ps` 进程输出流写入可读的状态变更（`building ...`、`built ...`、`... failed ...`）、`<name>> <line>` 格式的构建日志以及最终 Store 路径，替代原始 `@nix` JSON 记录。
- 任务结束时由 `pi-processes` 触发回合唤醒，`nix_jobs` 以 `context` 补充完整构建摘要（除非 `onSuccess` 为 `ignore`）。
- `nix_jobs({ action: "stop" })` 经由 `pi-processes` 发送中断信号，使 `/ps` 将其记录为正常停止而非失败退出。

## Bash 与进程调用拦截钩子

`tool_call` 钩子检查 `bash` 与 `process`（`action: "start"`）调用：

- 当 `nix_build` 启用时，匹配处于**命令位置**的 `nix build` 或 `nix-build`：位于命令开头，或紧随 `;`、`&&`、`||`、`|`、`(`、`$(`、换行符之后，前方允许环境变量赋值（如 `FOO=bar`）或包装命令（`sudo`、`time`、`nice`、`command`、`env`）。
- 当 `nix_check` 启用时，按相同规则匹配处于命令位置的 `nix flake check`。
- 当 `nix_log` 启用时，按相同规则匹配处于命令位置的 `nix log` 与 `nix-store -l` / `--read-log`。
- 普通参数中的文本（如 `git commit -m "run nix flake check"` 或 `echo nix-build`）不受影响。
- 命中后拦截原调用并提示改用 `nix_build`、`nix_check` 或 `nix_log`（来自 `process start` 时提示传入 `background: true`）。
- 不拦截 `nix eval` 与 `nix-instantiate --eval`：其输出常通过管道交给 `jq` 等命令处理。
