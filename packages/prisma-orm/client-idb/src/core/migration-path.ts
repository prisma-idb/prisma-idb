import type { MigrationPackage } from "@prisma/orm-framework/components/control";

/**
 * What {@link findMigrationPath} found. `missing` holds the invariants no path to the head provides. It is empty
 * when paths provide each of them, but no single path provides all.
 */
export type MigrationPathOutcome =
  | { readonly kind: "ok"; readonly path: readonly MigrationPackage[] }
  | { readonly kind: "unreachable" }
  | { readonly kind: "unsatisfiable"; readonly missing: readonly string[] };

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Orders two packages that leave the same contract, so every device takes the same path. */
function compareCandidates(a: MigrationPackage, b: MigrationPackage): number {
  return (
    compareText(a.metadata.createdAt, b.metadata.createdAt) ||
    compareText(a.metadata.to, b.metadata.to) ||
    compareText(a.metadata.migrationHash, b.metadata.migrationHash)
  );
}

function groupByOrigin(migrations: readonly MigrationPackage[]): Map<string | null, MigrationPackage[]> {
  const byOrigin = new Map<string | null, MigrationPackage[]>();
  for (const pkg of [...migrations].sort(compareCandidates)) {
    const group = byOrigin.get(pkg.metadata.from);
    if (group) group.push(pkg);
    else byOrigin.set(pkg.metadata.from, [pkg]);
  }
  return byOrigin;
}

interface Step {
  readonly hash: string | null;
  readonly covered: ReadonlySet<string>;
  readonly previous?: { readonly step: Step; readonly pkg: MigrationPackage };
}

/**
 * Finds the shortest path of packages from the contract `from` (`null` for a fresh database) to `to`
 * whose packages together provide every invariant in `required`.
 *
 * Among paths of the same length, a package that provides a missing invariant wins, then the earliest one.
 * The search visits each contract once per set of invariants covered on the way to it.
 */
export function findMigrationPath(
  migrations: readonly MigrationPackage[],
  from: string | null,
  to: string,
  required: ReadonlySet<string>
): MigrationPathOutcome {
  const byOrigin = groupByOrigin(migrations);
  const keyOf = (step: Step) => JSON.stringify([step.hash, [...step.covered].sort()]);
  const start: Step = { hash: from, covered: new Set() };
  const visited = new Set([keyOf(start)]);
  const queue = [start];
  let reached = false;
  const coveredAtHead = new Set<string>();

  // `queue` grows while it is walked, which makes this a breadth-first search.
  for (const step of queue) {
    if (step.hash === to) {
      reached = true;
      for (const id of step.covered) coveredAtHead.add(id);
      if (step.covered.size === required.size) {
        const path: MigrationPackage[] = [];
        for (let at = step.previous; at !== undefined; at = at.step.previous) path.push(at.pkg);
        return { kind: "ok", path: path.reverse() };
      }
    }
    const next = (byOrigin.get(step.hash) ?? []).map((pkg) => {
      const provided = pkg.metadata.providedInvariants.filter((id) => required.has(id) && !step.covered.has(id));
      return { pkg, provided };
    });
    next.sort((a, b) => Number(b.provided.length > 0) - Number(a.provided.length > 0));
    for (const { pkg, provided } of next) {
      const candidate: Step = {
        hash: pkg.metadata.to,
        covered: new Set([...step.covered, ...provided]),
        previous: { step, pkg },
      };
      const key = keyOf(candidate);
      if (visited.has(key)) continue;
      visited.add(key);
      queue.push(candidate);
    }
  }

  if (!reached) return { kind: "unreachable" };
  const missing = [...required].filter((id) => !coveredAtHead.has(id)).sort();
  return { kind: "unsatisfiable", missing };
}

/** Returns the packages of one cycle in the migrations, in order, or `undefined` when there is none. */
export function findMigrationCycle(migrations: readonly MigrationPackage[]): readonly MigrationPackage[] | undefined {
  const byOrigin = groupByOrigin(migrations);
  const finished = new Set<string | null>();
  for (const root of byOrigin.keys()) {
    const path: MigrationPackage[] = [];
    const stack = [{ hash: root, next: 0 }];
    const onStack = new Map<string | null, number>([[root, 0]]);
    while (stack.length > 0) {
      const frame = stack[stack.length - 1]!;
      const pkg = finished.has(frame.hash) ? undefined : byOrigin.get(frame.hash)?.[frame.next++];
      if (pkg === undefined) {
        finished.add(frame.hash);
        onStack.delete(frame.hash);
        stack.pop();
        path.pop();
        continue;
      }
      const cycleStart = onStack.get(pkg.metadata.to);
      if (cycleStart !== undefined) return [...path.slice(cycleStart), pkg];
      onStack.set(pkg.metadata.to, stack.length);
      path.push(pkg);
      stack.push({ hash: pkg.metadata.to, next: 0 });
    }
  }
  return undefined;
}
