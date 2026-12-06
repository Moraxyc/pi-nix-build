import { readFile } from "node:fs/promises";
import { dedupe } from "../format.ts";

/** An `inputDrvs` entry in a .drv file: `("/nix/store/…-foo.drv",["out"])`, or `(…,(…))` with dynamic derivations. */
const INPUT_DRV = /\("(\/[^"]+\.drv)",[[(]/g;
const READ_CONCURRENCY = 16;

export interface DrvSubgraph {
  unique: string[];
  /** For each drv, the subset of `unique` that directly depend on it. */
  dependents: Map<string, string[]>;
  /** Number of distinct known inputs in `unique` for each readable drv. */
  inDegree: Map<string, number>;
  readableCount: number;
}

/** Builds reverse dependency edges and known-input counts within `drvs`. */
export function buildDrvSubgraph(
  drvs: readonly string[],
  inputsOf: (drv: string) => readonly string[] | undefined,
): DrvSubgraph {
  const unique = dedupe(drvs);
  const known = new Set(unique);
  const dependents = new Map<string, string[]>();
  const inDegree = new Map<string, number>();
  let readableCount = 0;

  for (const drv of unique) {
    const inputs = inputsOf(drv);
    if (inputs === undefined) continue;
    readableCount++;
    const seenInputs = new Set<string>();
    let count = 0;
    for (const input of inputs) {
      if (input === drv || !known.has(input) || seenInputs.has(input)) continue;
      seenInputs.add(input);
      count++;
      const list = dependents.get(input);
      if (list) list.push(drv);
      else dependents.set(input, [drv]);
    }
    inDegree.set(drv, count);
  }

  return { unique, dependents, inDegree, readableCount };
}

/** Derivations in `drvs` that no other derivation in `drvs` depends on. */
export function topLevelDrvs(
  drvs: readonly string[],
  inputsOf: (drv: string) => readonly string[] | undefined,
  subgraph?: DrvSubgraph,
): string[] {
  const graph = subgraph ?? buildDrvSubgraph(drvs, inputsOf);
  return graph.unique.filter((drv) => (graph.dependents.get(drv)?.length ?? 0) === 0);
}

export interface InputPathsCache {
  get(drvPath: string): string[] | undefined;
  set(drvPath: string, inputs: string[]): void;
}

/** Extracts the 2nd top-level `[...]` (`inputDrvs`) from ATerm `.drv` text, skipping `env`. */
function extractInputDrvsSection(text: string): string {
  let depth = 0;
  let listIndex = 0;
  let start = -1;
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    if (inString) {
      if (ch === 0x5c)
        i++; // backslash escape
      else if (ch === 0x22) inString = false; // "
      continue;
    }
    if (ch === 0x22) {
      inString = true;
    } else if (ch === 0x5b) {
      // [
      if (depth === 0) {
        listIndex++;
        if (listIndex === 2) start = i;
      }
      depth++;
    } else if (ch === 0x5d) {
      // ]
      depth--;
      if (depth === 0 && listIndex === 2 && start >= 0) {
        return text.slice(start, i + 1);
      }
    }
  }
  return text;
}

/** Reads `inputDrvs` paths straight from a local `.drv` file; returns `undefined` if unreadable. */
export async function readDrvInputPaths(drvPath: string): Promise<string[] | undefined> {
  try {
    const text = await readFile(drvPath, "utf8");
    const section = extractInputDrvsSection(text);
    return Array.from(section.matchAll(INPUT_DRV), (match) => match[1]);
  } catch {
    return undefined;
  }
}

/**
 * Input derivations read straight from .drv files, which needs neither nix-command nor a Nix
 * process per derivation. A drv that cannot be read, for example in a store that is not mounted
 * locally, has no known inputs and shows up as a root.
 */
export class DependencyGraph {
  private readonly inputs = new Map<string, string[]>();
  private readonly requested = new Set<string>();
  private readonly queue: string[] = [];
  private queueHead = 0;
  private readonly idleWaiters: (() => void)[] = [];
  private reading = 0;
  private readonly onLoad: () => void;
  private readonly cache: InputPathsCache | undefined;
  /** Incremented whenever a new `.drv` input list finishes loading. */
  version = 0;

  constructor(onLoad: () => void, cache?: InputPathsCache) {
    this.onLoad = onLoad;
    this.cache = cache;
  }

  /** Starts reading drvs not requested before; `onLoad` runs after each one. */
  request(drvs: Iterable<string>): void {
    let hitCache = false;
    for (const drv of drvs) {
      if (this.requested.has(drv)) continue;
      this.requested.add(drv);
      const cached = this.cache?.get(drv);
      if (cached !== undefined) {
        this.inputs.set(drv, cached);
        this.version++;
        hitCache = true;
      } else {
        this.queue.push(drv);
      }
    }
    if (hitCache) this.onLoad();
    this.pump();
  }

  /** Requests `drvs` and resolves once every queued `.drv` read has settled. */
  load(drvs: Iterable<string>): Promise<void> {
    this.request(drvs);
    if (this.reading === 0 && this.queueHead >= this.queue.length) return Promise.resolve();
    return new Promise((resolve) => this.idleWaiters.push(resolve));
  }

  inputsOf(drv: string): readonly string[] | undefined {
    return this.inputs.get(drv);
  }

  private pump(): void {
    while (this.reading < READ_CONCURRENCY && this.queueHead < this.queue.length) {
      const drv = this.queue[this.queueHead++];
      this.reading++;
      readDrvInputPaths(drv)
        .then((inputs) => {
          if (inputs !== undefined) {
            this.inputs.set(drv, inputs);
            this.cache?.set(drv, inputs);
            this.version++;
          }
        })
        .finally(() => {
          this.reading--;
          this.onLoad();
          this.pump();
          if (this.reading === 0 && this.queueHead >= this.queue.length) {
            this.queue.length = 0;
            this.queueHead = 0;
            while (this.idleWaiters.length > 0) this.idleWaiters.shift()?.();
          }
        });
    }
  }
}
