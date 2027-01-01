import { buildDrvSubgraph } from "./nix/graph.ts";

export interface TreeNode {
  drv: string;
  children: TreeNode[];
}

/**
 * The builds matching `keep` and the dependents leading to them, as a forest rooted at the
 * builds nothing kept depends on. A shared dependency appears once, under its first dependent.
 */
export function dependencyForest(
  drvs: readonly string[],
  inputsOf: (drv: string) => readonly string[] | undefined,
  keep: (drv: string) => boolean,
): TreeNode[] {
  const { dependents } = buildDrvSubgraph(drvs, inputsOf);

  const kept = new Set<string>();
  const pending = drvs.filter(keep);
  while (pending.length > 0) {
    const drv = pending.pop() as string;
    if (kept.has(drv)) continue;
    kept.add(drv);
    pending.push(...(dependents.get(drv) ?? []));
  }

  const placed = new Set<string>();
  const grow = (drv: string): TreeNode => {
    placed.add(drv);
    const children: TreeNode[] = [];
    for (const input of inputsOf(drv) ?? []) {
      if (kept.has(input) && !placed.has(input)) children.push(grow(input));
    }
    return { drv, children };
  };
  const isRoot = (drv: string) => !(dependents.get(drv) ?? []).some((parent) => kept.has(parent));
  return drvs.filter((drv) => kept.has(drv) && isRoot(drv)).map(grow);
}

interface PrunedRow {
  drv: string;
  /** Tree connectors for this row, e.g. `""` for roots or `"│  ├─ "` for nested items. */
  prefix: string;
  /** Number of descendants hidden below this row due to the row budget. */
  hiddenDescendants: number;
  hiddenDrvs: string[];
}

export interface PrunedForest {
  rows: PrunedRow[];
  /** Top-level roots omitted when even depth 0 exceeds `maxRows`. */
  omittedRoots: number;
}

/**
 * Renders `roots` within `maxRows` lines by choosing the deepest uniform depth that fits.
 * When `roots` itself exceeds `maxRows`, keeps the leading roots and reports `omittedRoots`.
 */
export function pruneForest(roots: readonly TreeNode[], maxRows: number): PrunedForest {
  if (roots.length === 0 || maxRows <= 0) return { rows: [], omittedRoots: 0 };

  if (roots.length > maxRows) {
    const shownCount = maxRows > 1 ? maxRows - 1 : 1;
    const rows = roots.slice(0, shownCount).map((root) => {
      const hiddenDrvs = forestDrvs(root.children);
      return { drv: root.drv, prefix: "", hiddenDescendants: hiddenDrvs.length, hiddenDrvs };
    });
    return { rows, omittedRoots: roots.length - shownCount };
  }

  const perDepth: number[] = [];
  countByDepth(roots, perDepth, 0);
  let chosenDepth = 0;
  let cumulative = 0;
  for (let depth = 0; depth < perDepth.length; depth++) {
    cumulative += perDepth[depth];
    if (cumulative <= maxRows) chosenDepth = depth;
    else break;
  }

  const rows: PrunedRow[] = [];
  const walk = (nodes: readonly TreeNode[], indent: string, depth: number) => {
    nodes.forEach((node, index) => {
      const last = index === nodes.length - 1;
      const branch = depth === 0 ? "" : last ? "└─ " : "├─ ";
      const cut = depth === chosenDepth && node.children.length > 0;
      const hiddenDrvs = cut ? forestDrvs(node.children) : [];
      rows.push({
        drv: node.drv,
        prefix: `${indent}${branch}`,
        hiddenDescendants: hiddenDrvs.length,
        hiddenDrvs,
      });
      if (depth < chosenDepth) {
        const childIndent = depth === 0 ? indent : `${indent}${last ? "   " : "│  "}`;
        walk(node.children, childIndent, depth + 1);
      }
    });
  };
  walk(roots, "", 0);
  return { rows, omittedRoots: 0 };
}

function countByDepth(nodes: readonly TreeNode[], counts: number[], depth: number): void {
  if (nodes.length === 0) return;
  counts[depth] = (counts[depth] ?? 0) + nodes.length;
  for (const node of nodes) {
    if (node.children.length > 0) countByDepth(node.children, counts, depth + 1);
  }
}

/** Every drv in `nodes` and below them. */
export function forestDrvs(nodes: readonly TreeNode[]): string[] {
  const drvs: string[] = [];
  const visit = (level: readonly TreeNode[]) => {
    for (const node of level) {
      drvs.push(node.drv);
      visit(node.children);
    }
  };
  visit(nodes);
  return drvs;
}
