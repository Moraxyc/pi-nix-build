# 开发与架构说明

[English](../en/development.md) | 简体中文

## 代码结构

```text
├── flake.nix                  # 包输出与开发环境分区
├── nix/package.nix            # buildNpmPackage 打包定义
├── dev/
│   ├── flake.nix              # 开发专用输入
│   ├── flake-module.nix       # devShell、treefmt 与 pre-commit 配置
│   ├── checks.nix             # Flake 检查项定义
│   ├── check-upstream.ts      # 上游 Nix 与 nixpkgs 一致性校验脚本
│   └── showcase/              # 生成 docs/assets 中的 README 动画
└── src/
    ├── index.ts               # 扩展入口、快捷键注册与退出清理
    ├── command.ts             # Nix 命令契约、工具名常量与命令标签格式化
    ├── build-run.ts           # 构建生命周期、快照节流与失败摘要
    ├── runner.ts              # Nix 子进程管理、完整 stderr 日志与信号处理
    ├── details.ts             # 可序列化的工具结果快照
    ├── profile.ts             # 构建耗时剖析、关键路径 DAG 分析与构建机分布统计
    ├── render.ts              # 状态行、进度条、依赖树与完成态渲染
    ├── tree.ts                # 依赖树构建器
    ├── widget.ts              # 编辑器上方进度组件与鼠标命中检测
    ├── detail-view.ts         # 全屏详情视图
    ├── pointer.ts             # 指针移出检测包装器
    ├── history.ts             # 耗时历史存储与中位数预估
    ├── runs.ts                # 会话运行记录与重复失败记录
    ├── logs.ts                # nix_log 日志查找与检索
    ├── format.ts              # 时长、字节、主机 URI 与单行文本格式化
    ├── live.ts                # 共享 LiveRun 与 LiveSink 接口
    ├── schema.ts              # TypeBox StringEnum 辅助函数
    ├── hooks/
    │   └── bash.ts            # Shell 与 process start 拦截钩子
    ├── jobs/
    │   ├── manager.ts         # 后台任务管理与消息投递
    │   ├── query.ts           # 推导解析、模式匹配与字节截断辅助
    │   ├── drv.ts             # nix_jobs drv 本地 .drv 上下文与环境检索
    │   ├── watches.ts         # 监听条件判定
    │   └── processes.ts       # 可选的 pi-processes 事件总线集成
    ├── nix/
    │   ├── diagnostics.ts     # 高频 Nix 错误的结构化根因提示分类器
    │   ├── drv.ts             # nix derivation show 读取器与失败推导上下文提取器
    │   ├── drv-diff.ts        # 与此前匹配的 .drv 做因果差异比对
    │   ├── drv-diff-format.ts # .drv 差异中取值、env 与输入的格式化
    │   ├── drv-match.ts       # 将待构建推导与会话中此前的 .drv 路径配对
    │   ├── drv-session.ts     # 按目标记录的会话 .drv 基线
    │   ├── frontier.ts        # dry-run 计划的重编前沿
    │   ├── events.ts          # @nix internal-json 解析器
    │   ├── excerpt.ts         # 构建日志报错摘录
    │   ├── hash-sites.ts      # 定位不匹配的固定输出 hash 写在何处
    │   ├── state.ts           # 构建、传输与 CA 推导状态机
    │   ├── graph.ts           # 本地 .drv 依赖读取器
    │   └── store.ts           # Store 路径与哈希辅助函数
    └── tools/
        ├── build.ts           # nix_build 工具注册
        ├── build-command.ts   # nix_build 参数校验与命令构造
        ├── check.ts           # nix_check 工具注册
        ├── check-command.ts   # nix_check 参数校验与命令构造
        ├── eval.ts            # nix_eval 工具注册与结果输出
        ├── eval-command.ts    # nix_eval 参数校验与命令构造
        ├── legacy-source.ts   # nix-build 与 nix-instantiate 共用的 file、expr、attrs 参数
        ├── run-tool.ts        # 前台/后台执行与渲染共享辅助逻辑
        ├── jobs.ts            # nix_jobs 工具注册与消息渲染
        └── log.ts             # nix_log 工具注册
```

## 本地开发

进入 Nix 开发环境（包含 Node.js、esbuild、TypeScript、Biome、`treefmt` 及 pre-commit 钩子）：

```bash
nix develop
```

常用 npm 脚本：

```bash
# 使用 esbuild 打包 dist/index.mjs
npm run build

# TypeScript 类型检查
npm run typecheck

# Biome 代码规范与格式检查
npm run lint
```

使用 Nix 格式化代码：

```bash
nix fmt
```

## README 动画

`docs/assets/*.webp` 由 `dev/showcase/` 用当前源码生成。在仓库根目录执行 `npm ci` 后运行：

```bash
# 重新生成全部动画并覆盖 docs/assets
nix run .#showcase

# 只生成部分场景，输出到其他目录，并保留中间帧（SVG/PNG）
nix run .#showcase -- detail-view --out /tmp/showcase --keep
```

场景（`live-progress`、`detail-view`、`failure-diagnostics`）定义在 `dev/showcase/scenes.ts`。脚本把合成的 `@nix` internal-json 记录交给 `BuildState`，用 pi 导出的组件和 `TuiAltScreen` 拼出全屏界面，按固定时钟逐帧取屏幕内容，再经 `resvg` 栅格化、`img2webp` 合成无损动画。时钟、store 哈希和字体都是固定的，同一份源码两次运行的输出逐字节相同。

## Flake 检查与上游一致性校验

运行完整检查套件：

```bash
nix flake check
```

包含以下检查项：

1. `package`：在 Nix 沙盒中构建 `nix/package.nix`。
2. `typecheck`：对 `src/`、`dev/check-upstream.ts` 与 `dev/showcase/` 执行 `tsc --noEmit`。
3. `lint`：执行 `biome lint --vcs-enabled=false`。
4. `upstream`：对照 `dev/flake.nix` 中锁定的 `nix` 与 `nixpkgs` 源码运行 `node dev/check-upstream.ts <nix> <nixpkgs>`，校验：
   - `src/nix/events.ts` 中的 `ActivityType`、`ResultType`、`Verbosity` 与 `nix/util/logging.hh`、`nix/util/error.hh` 一致。
   - `src/nix/state.ts` 中的 `UPSTREAM_MESSAGES` 与 `src/nix/diagnostics.ts` 中的 `UPSTREAM_DIAGNOSTIC_MESSAGES` 片段仍存在于 Nix C++ 源码中。
   - `src/nix/state.ts` 中的 `STDENV_PHASES` 与 `pkgs/stdenv/generic/setup.sh` 的 `definePhases()` 一致。
5. `treefmt`：校验 `nixfmt` 与 `biome` 格式规范。

## 实现说明

- **64 位活动 ID**：Nix 在 `@nix` JSON 记录中输出的 `id` 与 `parent` 为 64 位整数，直接按 JavaScript `Number` 解析会丢失精度。`src/nix/events.ts` 在调用 `JSON.parse` 前先将这两个字段改写为 JSON 字符串。
- **直接读取 `.drv` 依赖图**：`src/nix/graph.ts` 直接读取本地 `.drv` 文件解析 `inputDrvs`（最多 16 路并发），避免为每个推导启动 `nix` 子进程。当 `.drv` 无法在本地读取时（例如未挂载的远程 Store），对应推导作为顶层节点展示。
- **内容寻址（CA）推导**：若 Nix 实际构建的解析后 `.drv` 路径与初始计划不同，`BuildState` 会按同名将其关联至对应的待构建项。
- **指针移出检测**：`src/pointer.ts` 在存在 `dispatchMouseToLayout` 方法时对其进行包装，以便光标移出组件后清除悬停高亮。若未来 `pi-tui` 移除或重命名该内部方法，移出检测将自动跳过，不影响渲染与点击。
