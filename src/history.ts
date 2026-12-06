import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { drvStem } from "./nix/store.ts";

/** Durations kept per derivation name and builder, as rom does. */
const RUNS_KEPT = 10;
/** Cap on distinct `<name>@<host>` keys kept on disk so the history file stays bounded. */
const MAX_ENTRIES = 5_000;
const FORMAT_VERSION = 1;

interface HistoryFile {
  version: typeof FORMAT_VERSION;
  /** `<name>@<host>` → durations in ms, oldest first. */
  durations: Record<string, number[]>;
}

export interface Sample {
  name: string;
  host?: string;
  ms: number;
}

export function defaultHistoryFile(): string {
  const stateHome = process.env.XDG_STATE_HOME || join(homedir(), ".local", "state");
  return join(stateHome, "pi-nix-build", "durations.json");
}

function key(name: string, host: string | undefined): string {
  return `${name}@${host ?? "local"}`;
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = sorted.length >> 1;
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

async function readHistory(file: string): Promise<HistoryFile> {
  try {
    const parsed = JSON.parse(await readFile(file, "utf8")) as HistoryFile;
    if (parsed.version === FORMAT_VERSION) return parsed;
  } catch {
    // Missing or unreadable history only means no estimates.
  }
  return { version: FORMAT_VERSION, durations: {} };
}

function appendRuns(map: Map<string, number[]>, k: string, runs: readonly number[]): void {
  const list = map.get(k);
  if (list) list.push(...runs);
  else map.set(k, [...runs]);
}

function toMedians(groups: Map<string, number[]>): Map<string, number> {
  const medians = new Map<string, number>();
  for (const [k, runs] of groups) {
    if (runs.length > 0) medians.set(k, median(runs));
  }
  return medians;
}

export class DurationHistory {
  private readonly file: string;
  private exact = new Map<string, number>();
  /** Medians by `drvStem@host`, so a version bump still has an estimate. */
  private byStem = new Map<string, number>();
  /** Medians across all builders, for dry-run estimates before a builder is chosen. */
  private byNameAny = new Map<string, number>();
  private byStemAny = new Map<string, number>();

  private constructor(file: string, durations: Record<string, number[]>) {
    this.file = file;
    this.index(durations);
  }

  static async load(file = defaultHistoryFile()): Promise<DurationHistory> {
    return new DurationHistory(file, (await readHistory(file)).durations);
  }

  estimate(name: string, host: string | undefined, anyHost = false): number | undefined {
    const exact = this.exact.get(key(name, host));
    if (exact !== undefined) return exact;
    const stem = drvStem(name);
    const similar = this.byStem.get(key(stem, host));
    if (similar !== undefined) return similar;
    if (!anyHost) return undefined;
    return this.byNameAny.get(name) ?? this.byStemAny.get(stem);
  }

  /** Merges with the file on disk first, so concurrent pi sessions do not drop each other's runs. */
  async record(samples: readonly Sample[]): Promise<void> {
    if (samples.length === 0) return;
    const { durations } = await readHistory(this.file);
    for (const sample of samples) {
      const entry = key(sample.name, sample.host);
      const runs = [...(durations[entry] ?? []), Math.round(sample.ms)].slice(-RUNS_KEPT);
      // Re-insert so recently built derivations stay at the tail for eviction.
      delete durations[entry];
      durations[entry] = runs;
    }
    const keys = Object.keys(durations);
    for (let i = 0; i < keys.length - MAX_ENTRIES; i++) {
      delete durations[keys[i]];
    }
    this.index(durations);
    const temporary = `${this.file}.${process.pid}.tmp`;
    await mkdir(dirname(this.file), { recursive: true });
    await writeFile(temporary, JSON.stringify({ version: FORMAT_VERSION, durations }));
    await rename(temporary, this.file);
  }

  private index(durations: Record<string, number[]>): void {
    const exact = new Map<string, number>();
    const byStem = new Map<string, number[]>();
    const byNameAny = new Map<string, number[]>();
    const byStemAny = new Map<string, number[]>();
    for (const [entry, runs] of Object.entries(durations)) {
      if (runs.length === 0) continue;
      // Store names have no `@`; builder URIs such as `ssh-ng://user@host` can.
      const at = entry.indexOf("@");
      if (at < 0) continue;
      const name = entry.slice(0, at);
      const host = entry.slice(at + 1);
      const stem = drvStem(name);
      exact.set(entry, median(runs));
      appendRuns(byStem, key(stem, host), runs);
      appendRuns(byNameAny, name, runs);
      appendRuns(byStemAny, stem, runs);
    }
    this.exact = exact;
    this.byStem = toMedians(byStem);
    this.byNameAny = toMedians(byNameAny);
    this.byStemAny = toMedians(byStemAny);
  }
}
