import type { Task } from './types.ts';

/**
 * Computes transitive non-done dependents for every task via `dependsOn`.
 * If B dependsOn A and C dependsOn B (and neither is done), then A unblocks {B, C}.
 */
export function computeUnblocksMap(tasks: Task[]): Map<string, Set<string>> {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const directDependents = new Map<string, string[]>();

  for (const task of tasks) {
    directDependents.set(task.id, []);
  }

  for (const task of tasks) {
    const seenDeps = new Set<string>();
    for (const depId of task.dependsOn) {
      if (byId.has(depId) && depId !== task.id && !seenDeps.has(depId)) {
        seenDeps.add(depId);
        directDependents.get(depId)!.push(task.id);
      }
    }
  }

  const unblocksMap = new Map<string, Set<string>>();

  for (const task of tasks) {
    const traversed = new Set<string>();
    const activeDependents = new Set<string>();
    const queue = [...(directDependents.get(task.id) ?? [])];

    while (queue.length > 0) {
      const current = queue.shift()!;
      if (current === task.id || traversed.has(current)) {
        continue;
      }
      traversed.add(current);
      if (byId.get(current)?.status !== 'done') {
        activeDependents.add(current);
      }
      const next = directDependents.get(current);
      if (next) {
        for (const dep of next) {
          if (!traversed.has(dep) && dep !== task.id) {
            queue.push(dep);
          }
        }
      }
    }

    unblocksMap.set(task.id, activeDependents);
  }

  return unblocksMap;
}
