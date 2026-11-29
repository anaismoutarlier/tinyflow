import type { WorkflowDefinition } from "@tinyflow/schemas";

export interface StepPlan {
	/** Nodes to run next: the target of every edge that leaves the selected port. */
	next: string[];
	/** Nodes that can no longer run: everything downstream of the ports that were not selected. */
	skipped: string[];
}

/**
 * Decides what happens in the graph after a step finishes.
 *
 * Pure graph logic with no run state: the planner is asked once per finished
 * step, and the caller persists its answer in the same transaction as the
 * step result. That is only correct because a valid workflow gives every node
 * at most one incoming edge (decision D10) — a node is then enabled or ruled
 * out by exactly one upstream step, so no "have all prerequisites finished?"
 * bookkeeping is needed. Joins would need that bookkeeping and are rejected
 * by the validator.
 */
export class GraphPlanner {
	/**
	 * `selectedPort` is the port the finished node continued on. Pass null when
	 * it continued on none (the node was skipped or has no outputs); every
	 * downstream node is then skipped.
	 */
	planNext(definition: WorkflowDefinition, nodeId: string, selectedPort: string | null): StepPlan {
		const next = new Set<string>();
		const unselected = new Set<string>();

		for (const edge of definition.edges) {
			if (edge.from.nodeId !== nodeId) continue;
			if (selectedPort !== null && edge.from.port === selectedPort) {
				next.add(edge.to.nodeId);
			} else {
				unselected.add(edge.to.nodeId);
			}
		}

		// Cannot overlap in a valid workflow. Checked anyway so that the answer
		// never says "run this" and "skip this" about the same node.
		const stillRunning = new Set(next);
		for (const id of next) {
			for (const descendant of this.descendants(definition, id)) stillRunning.add(descendant);
		}

		const skipped = new Set<string>();
		for (const id of unselected) {
			skipped.add(id);
			for (const descendant of this.descendants(definition, id)) skipped.add(descendant);
		}
		for (const id of stillRunning) skipped.delete(id);
		skipped.delete(nodeId);

		return { next: [...next], skipped: [...skipped] };
	}

	/** Every node from which `nodeId` can be reached, excluding `nodeId` itself. */
	ancestors(definition: WorkflowDefinition, nodeId: string): Set<string> {
		return walk(nodeId, (id) => definition.edges.filter((edge) => edge.to.nodeId === id).map((edge) => edge.from.nodeId));
	}

	/** Every node that can be reached from `nodeId`, excluding `nodeId` itself. */
	descendants(definition: WorkflowDefinition, nodeId: string): Set<string> {
		return walk(nodeId, (id) => definition.edges.filter((edge) => edge.from.nodeId === id).map((edge) => edge.to.nodeId));
	}
}

// Iterative so that a long chain cannot overflow the stack; the visited set makes it terminate on cycles.
function walk(startId: string, neighbors: (nodeId: string) => string[]): Set<string> {
	const visited = new Set<string>();
	const pending = [startId];

	while (pending.length > 0) {
		const current = pending.pop() as string;
		for (const neighbor of neighbors(current)) {
			if (!visited.has(neighbor)) {
				visited.add(neighbor);
				pending.push(neighbor);
			}
		}
	}

	visited.delete(startId);
	return visited;
}
