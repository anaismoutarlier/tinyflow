import {
  WorkflowDefinition,
  WorkflowNode,
  WorkflowEdge
} from '@tinyflow/schemas';

interface ValidationError {
  code: string;
  message: string;
  nodeId?: string;
  edgeId?: string;
}

/**
 * Validates a workflow definition for correctness.
 * Rules:
 * - Exactly one trigger node
 * - Graph is acyclic
 * - All referenced nodes exist
 * - All nodes are reachable from trigger (or marked disconnected)
 * - Every path terminates
 */
export class GraphValidator {
  validate(definition: WorkflowDefinition): { valid: boolean; errors: ValidationError[] } {
    const errors: ValidationError[] = [];

    // Check exactly one trigger
    const triggers: WorkflowNode[] = definition.nodes.filter((n: WorkflowNode) =>
      n.kind === 'manualTrigger' ||
      n.kind === 'webhookTrigger' ||
      n.kind === 'scheduleTrigger'
    );

    if (triggers.length === 0) {
      errors.push({ code: 'NO_TRIGGER', message: 'Workflow must have exactly one trigger node' });
    } else if (triggers.length > 1) {
      errors.push({ code: 'MULTIPLE_TRIGGERS', message: 'Workflow must have exactly one trigger node', nodeId: triggers[1].id });
    }

    // Check no incoming edges to trigger
    if (triggers.length === 1) {
      const trigger: WorkflowNode = triggers[0];
      const incomingEdges: WorkflowEdge[] = definition.edges.filter((e: WorkflowEdge) => e.to.nodeId === trigger.id);
      if (incomingEdges.length > 0) {
        errors.push({
          code: 'TRIGGER_HAS_INCOMING',
          message: 'Trigger node cannot have incoming edges',
          nodeId: trigger.id,
          edgeId: incomingEdges[0].id
        });
      }
    }

    // Check all edge references are valid
    const nodeIds = new Set(definition.nodes.map((n: WorkflowNode) => n.id));
    for (const edge of definition.edges) {
      if (!nodeIds.has(edge.from.nodeId)) {
        errors.push({
          code: 'INVALID_EDGE_SOURCE',
          message: `Edge references non-existent source node ${edge.from.nodeId}`,
          edgeId: edge.id
        });
      }
      if (!nodeIds.has(edge.to.nodeId)) {
        errors.push({
          code: 'INVALID_EDGE_TARGET',
          message: `Edge references non-existent target node ${edge.to.nodeId}`,
          edgeId: edge.id
        });
      }
    }

    // Check for cycles (DAG validation)
    const cycles = this.findCycles(definition.nodes, definition.edges);
    for (const cycle of cycles) {
      errors.push({
        code: 'CYCLE_DETECTED',
        message: `Cycle detected: ${cycle.join(' -> ')}`,
        nodeId: cycle[0]
      });
    }

    // Check all nodes are reachable from trigger
    if (triggers.length === 1) {
      const reachable = this.findReachableNodes(triggers[0].id, definition.edges);
      const unreachableNodes = definition.nodes.filter((n: WorkflowNode) =>
        n.id !== triggers[0].id && !reachable.has(n.id)
      );
      for (const node of unreachableNodes) {
        errors.push({
          code: 'UNREACHABLE_NODE',
          message: `Node ${node.id} is not reachable from trigger`,
          nodeId: node.id
        });
      }
    }

    return {
      valid: errors.length === 0,
      errors
    };
  }

  /**
   * Finds the topological order of nodes from trigger.
   * Returns node IDs in execution order.
   */
  topologicalSort(definition: WorkflowDefinition): string[] {
    const nodes = new Map(definition.nodes.map((n: WorkflowNode) => [n.id, n]));
    const edges = new Map<string, Set<string>>();

    // Build adjacency list
    for (const node of definition.nodes) {
      if (!edges.has(node.id)) {
        edges.set(node.id, new Set<string>());
      }
    }

    for (const edge of definition.edges) {
      edges.get(edge.from.nodeId)!.add(edge.to.nodeId);
    }

    // Find trigger
    const trigger = definition.nodes.find((n: WorkflowNode) =>
      n.kind === 'manualTrigger' ||
      n.kind === 'webhookTrigger' ||
      n.kind === 'scheduleTrigger'
    );

    if (!trigger) return [];

    // Kahn's algorithm for topological sort
    const inDegree = new Map<string, number>();
    for (const nodeId of nodes.keys()) {
      inDegree.set(nodeId, 0);
    }

    for (const targets of edges.values()) {
      for (const target of targets) {
        inDegree.set(target, (inDegree.get(target) ?? 0) + 1);
      }
    }

    const queue: string[] = [trigger.id];
    const result: string[] = [];

    while (queue.length > 0) {
      const current = queue.shift();
      if (!current) break;

      result.push(current);

      for (const next of edges.get(current) || []) {
        inDegree.set(next, (inDegree.get(next) ?? 1) - 1);
        if (inDegree.get(next) === 0) {
          queue.push(next);
        }
      }
    }

    return result;
  }

  private findCycles(nodes: WorkflowNode[], edges: WorkflowEdge[]): string[][] {
    const adjacencyList = new Map<string, Set<string>>();
    for (const node of nodes) {
      adjacencyList.set(node.id, new Set<string>());
    }

    for (const edge of edges) {
      adjacencyList.get(edge.from.nodeId)!.add(edge.to.nodeId);
    }

    const visited = new Set<string>();
    const recursionStack = new Set<string>();
    const cycles: string[][] = [];

    const dfs = (nodeId: string, path: string[]): void => {
      visited.add(nodeId);
      recursionStack.add(nodeId);
      const currentPath: string[] = [...path, nodeId];

      const neighbors = adjacencyList.get(nodeId);
      if (neighbors) {
        for (const neighbor of neighbors) {
          if (!visited.has(neighbor)) {
            dfs(neighbor, currentPath);
          } else if (recursionStack.has(neighbor)) {
            const cycleStart = currentPath.indexOf(neighbor);
            if (cycleStart !== -1) {
              const cycle = currentPath.slice(cycleStart).concat([neighbor]);
              cycles.push(cycle);
            }
          }
        }
      }

      recursionStack.delete(nodeId);
    };

    for (const node of nodes) {
      if (!visited.has(node.id)) {
        dfs(node.id, []);
      }
    }

    return cycles;
  }

  private findReachableNodes(startId: string, edges: WorkflowEdge[]): Set<string> {
    const adjacencyList = new Map<string, Set<string>>();
    for (const edge of edges) {
      if (!adjacencyList.has(edge.from.nodeId)) {
        adjacencyList.set(edge.from.nodeId, new Set<string>());
      }
      adjacencyList.get(edge.from.nodeId)!.add(edge.to.nodeId);
    }

    const reachable = new Set<string>();
    const queue: string[] = [startId];

    while (queue.length > 0) {
      const current = queue.shift();
      if (!current || reachable.has(current)) continue;

      reachable.add(current);

      const neighbors = adjacencyList.get(current);
      if (neighbors) {
        for (const next of neighbors) {
          if (!reachable.has(next)) {
            queue.push(next);
          }
        }
      }
    }

    return reachable;
  }
}

export function validateWorkflow(definition: WorkflowDefinition): { valid: boolean; errors: ValidationError[] } {
  const validator = new GraphValidator();
  return validator.validate(definition);
}
