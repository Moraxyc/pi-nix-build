import { spawn } from "node:child_process";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { createInterface } from "node:readline";
import type { NixProgram } from "./command.ts";
import { ActivityType, parseLine, ResultType } from "./nix/events.ts";
import { type Build, BuildState } from "./nix/state.ts";

/** Nix stops builds and closes daemon connections on SIGINT; SIGKILL only if it hangs. */
const KILL_GRACE_MS = 5_000;
/** Prune temp logs older than 7 days once per process so /tmp (often tmpfs) does not fill up. */
const LOG_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
/** Compact nlohmann::json suffix on Nix `result` records, used to skip non-target log lines before JSON.parse. */
const COMPACT_RESULT_TAIL = /,"id":(\d+),"type":(\d+)\}$/;

let prunedTempLogs = false;

export interface NixRun {
  /** Full argument list, including the logging flags added here. */
  args: string[];
  state: BuildState;
  /** Every stderr line, for `nix log`-style inspection after the tool result is truncated. */
  logFile: string;
  pid: number | undefined;
  done: Promise<NixExit>;
}

export interface NixExit {
  code: number | null;
  cancelled: boolean;
  stdout: string;
  /** stderr lines that are not internal-json records. */
  plainStderr: string[];
}

export async function runNix(options: {
  program: NixProgram;
  args: string[];
  cwd: string;
  /** Added to the inherited environment. */
  env?: Record<string, string>;
  signal?: AbortSignal;
  /** Own process group, so a process manager can signal Nix and everything it started. */
  detached?: boolean;
  /** Called with every builder log line as it arrives, before `Build.log` trims its tail. */
  onLog?: (build: Build, line: string) => void;
  /** Called after each batch of applied events. */
  onChange: (now: number) => void;
}): Promise<NixRun> {
  const args = [...options.args, "--log-format", "internal-json", "-v"];
  const logDir = join(tmpdir(), "pi-nix-build");
  await mkdir(logDir, { recursive: true });
  if (!prunedTempLogs) {
    prunedTempLogs = true;
    void pruneStaleLogs(logDir);
  }
  const logFile = join(logDir, `${Date.now()}-${process.pid}.log`);
  const log = createWriteStream(logFile);
  const state = new BuildState();
  state.onLog = options.onLog;
  const plainStderr: string[] = [];

  const child = spawn(options.program, args, {
    cwd: options.cwd,
    env: options.env && { ...process.env, ...options.env },
    stdio: ["ignore", "pipe", "pipe"],
    detached: options.detached,
  });
  let cancelled = false;
  let killTimer: NodeJS.Timeout | undefined;
  const cancel = () => {
    cancelled = true;
    child.kill("SIGINT");
    killTimer = setTimeout(() => child.kill("SIGKILL"), KILL_GRACE_MS);
  };
  if (options.signal?.aborted) cancel();
  else options.signal?.addEventListener("abort", cancel, { once: true });
  // A child does not get a signal when pi exits, and would keep building.
  const stopOnExit = () => child.kill("SIGINT");
  process.once("exit", stopOnExit);
  const detach = () => {
    clearTimeout(killTimer);
    options.signal?.removeEventListener("abort", cancel);
    process.off("exit", stopOnExit);
  };

  let stdout = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    stdout += chunk;
  });

  const lines = createInterface({ input: child.stderr, crlfDelay: Number.POSITIVE_INFINITY });
  lines.on("line", (line) => {
    log.write(`${line}\n`);
    const now = Date.now();
    const event = parseLine(line);
    if (event) state.apply(event, now);
    else if (line.trim()) plainStderr.push(line);
    options.onChange(now);
  });

  const done = new Promise<NixExit>((resolve, reject) => {
    child.on("error", (error: NodeJS.ErrnoException) => {
      detach();
      log.end();
      reject(
        error.code === "ENOENT"
          ? new Error(
              `${options.program} is not on PATH. Install Nix or start pi from a shell that provides it.`,
            )
          : error,
      );
    });
    child.on("close", (code) => {
      detach();
      state.dropSucceededLogs();
      log.end(() => resolve({ code, cancelled, stdout, plainStderr }));
    });
  });

  return { args, state, logFile, pid: child.pid, done };
}

/**
 * Every builder output line of the given derivations, replayed from a run's log file in one pass.
 * `Build.log` keeps only the tail; this reads whole logs on demand, also while the run is still
 * writing `logFile`.
 */
export async function readBuildLogs(
  logFile: string,
  drvs: Iterable<string>,
): Promise<Map<string, string[]>> {
  const logs = new Map<string, string[]>();
  for (const drv of drvs) logs.set(drv, []);
  if (logs.size === 0) return logs;
  const state = new BuildState();
  state.onLog = (build, line) => {
    logs.get(build.drv)?.push(line);
  };
  const targetActivities = new Set<string>();
  const input = createReadStream(logFile, { encoding: "utf8" });
  for await (const line of createInterface({ input, crlfDelay: Number.POSITIVE_INFINITY })) {
    if (!line.startsWith("@nix ")) continue;
    const tail = line.startsWith('@nix {"action":"result",')
      ? COMPACT_RESULT_TAIL.exec(line)
      : null;
    if (tail) {
      const type = Number(tail[2]);
      if (
        (type !== ResultType.BuildLogLine && type !== ResultType.PostBuildLogLine) ||
        !targetActivities.has(tail[1])
      ) {
        continue;
      }
    } else if (line.includes('"action":"msg"') && line.includes("evaluating file '")) {
      continue;
    }
    const event = parseLine(line);
    if (!event) continue;
    switch (event.action) {
      case "start":
        if (event.type !== ActivityType.Build) break;
        state.apply(event, 0);
        {
          const drv = state.activityDrv(event.id);
          if (drv && logs.has(drv)) targetActivities.add(event.id);
        }
        break;
      case "stop":
        targetActivities.delete(event.id);
        state.apply(event, 0);
        break;
      case "result":
        if (
          (event.type === ResultType.BuildLogLine || event.type === ResultType.PostBuildLogLine) &&
          targetActivities.has(event.id)
        ) {
          state.apply(event, 0);
        }
        break;
      case "msg":
        state.apply(event, 0);
        break;
    }
  }
  return logs;
}

/**
 * Every builder output line of one derivation, replayed from a run's log file. `Build.log` keeps
 * only the tail; this reads the whole log on demand, also while the run is still writing it.
 */
export async function readBuildLog(logFile: string, drv: string): Promise<string[]> {
  return (await readBuildLogs(logFile, [drv])).get(drv) ?? [];
}

/** Path next to a run's log file, sharing its prefix (for example `.out` or `-foo.log`). */
export function runArtifactPath(logFile: string, suffix: string): string {
  return `${logFile.replace(/\.log$/, "")}${suffix}`;
}

/** Path of a derivation's extracted plain-text build log next to the run's raw `@nix` log file. */
export function buildLogPath(logFile: string, drv: string): string {
  return runArtifactPath(logFile, `-${basename(drv, ".drv")}.log`);
}

/** Writes a clean plain-text build log as read-only so editors warn before modifying a snapshot. */
export async function writePlainLog(file: string, lines: readonly string[]): Promise<void> {
  // The mode applies only when the file is created. Read-only makes an editor warn before
  // changing a copy that nothing reads back.
  await rm(file, { force: true });
  await writeFile(file, lines.map((line) => `${line}\n`).join(""), { mode: 0o444 });
}

async function pruneStaleLogs(logDir: string): Promise<void> {
  try {
    const cutoff = Date.now() - LOG_MAX_AGE_MS;
    const entries = await readdir(logDir);
    await Promise.all(
      entries.map(async (entry) => {
        const file = join(logDir, entry);
        try {
          const info = await stat(file);
          if (info.isFile() && info.mtimeMs < cutoff) await rm(file, { force: true });
        } catch {
          // Concurrent removal or unreadable entry; skip.
        }
      }),
    );
  } catch {
    // Best-effort cleanup only.
  }
}
