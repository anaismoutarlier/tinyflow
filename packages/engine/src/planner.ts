import { WorkflowDefinition, WorkflowEdge } from '@tinyflow/schemas';

export interface StepToExecute {
  nodeId: string;
  prerequisites: string[];  // Node IDs that must complete first
}

/**
 * Graph planner determines which steps are eligible to execute next,
 * based on completed steps and branching decisions.
 */
export class GraphPlanner {
  /**
   * Find all steps eligible for execution given the current run state.
   * A step is eligible if:
   * - All its prerequisite nodes have executed
   * - It hasn't been executed yet
   * - Its branch was selected (not skipped)
   */
  findEligibleSteps(
    definition: WorkflowDefinition,
    executedNodeIds: Set<string>,
    skippedNodeIds: Set<string>
  ): StepToExecute[] {
    const adjacencyList = this.buildAdjacencyList(definition.edges);
    const incomingEdges = this.buildIncomingEdges(definition.edges);
    const eligible: StepToExecute[] = [];

    for (const node of definition.nodes) {
      // Skip already executed or skipped nodes
      if (executedNodeIds.has(node.id) || skippedNodeIds.has(node.id)) {
        continue;
      }

      // Find all incoming edges
      const incoming = incomingEdges.get(node.id) || [];

      // Check if all prerequisites are met
      const prerequisites: string[] = [];
      let allPrereqsExecuted = true;

      for (const edge of incoming) {
        const sourceNodeId = edge.from.nodeId;
        prerequisites.push(sourceNodeId);

        if (!executedNodeIds.has(sourceNodeId)) {
          allPrereqsExecuted = false;
          break;
        }
      }

      if (allPrereqsExecuted && incoming.length > 0) {
        eligible.push({ nodeId: node.id, prerequisites });
      }
    }

    return eligible;
  }

  /**
   * Find which branches to skip after a branching node executes.
   * For If/Else, if 'true' branch is selected, mark all nodes only on 'false' as skipped.
   */
  findSkippedBranches(
    definition: WorkflowDefinition,
    executedNodeIds: Set<string>,
    selectedOutputs: Map<string, string>  // nodeId -> selectedPort
  ): Set<string> {
    const skipped = new Set<string>();
    const adjacencyList = this.buildAdjacencyList(definition.edges);

    for (const [nodeId, selectedPort] of selectedOutputs.entries()) {
      // Find all outgoing edges from this node
      const outgoing = adjacencyList.get(nodeId) || [];

      for (const edge of outgoing) {
        // If this output was not selected, all descendants are skipped
        if (edge.from.port !== selectedPort) {
          this.markBranchSkipped(edge.to.nodeId, definition, executedNodeIds, skipped);
        }
      }
    }

    return skipped;
  }

  private markBranchSkipped(
    startNodeId: string,
    definition: WorkflowDefinition,
    executedNodeIds: Set<string>,
    skipped: Set<string>
  ): void {
    if (skipped.has(startNodeId) || executedNodeIds.has(startNodeId)) {
      return;  // Already processed or executed
    }

    skipped.add(startNodeId);
    const adjacencyList = this.buildAdjacencyList(definition.edges);

    // Recursively skip all descendants
    for (const edge of adjacencyList.get(startNodeId) || []) {
      this.markBranchSkipped(edge.to.nodeId, definition, executedNodeIds, skipped);
    }
  }

  /**
   * Check if a run should terminate (all terminal paths completed).
   */
  isRunTerminal(
    definition: WorkflowDefinition,
    executedNodeIds: Set<string>,
    skippedNodeIds: Set<string>
  ): boolean {
    for (const node of definition.nodes) {
      if (node.kind === 'end') {
        // If we find an 'end' node that is not executed or skipped, run is not terminal
        if (!executedNodeIds.has(node.id) && !skippedNodeIds.has(node.id)) {
          // Check if it's reachable from trigger
          const isReachable = this.isReachable(node.id, definition);
          if (isReachable) {
            return false;
          }
        }
      }
    }
    return true;
  }

  private isReachable(targetNodeId: string, definition: WorkflowDefinition): boolean {
    const incomingEdges = this.buildIncomingEdges(definition.edges);
    const visited = new Set<string>();

    const dfs = (nodeId: string): boolean => {
      if (visited.has(nodeId)) return false;
      visited.add(nodeId);

      if (nodeId === targetNodeId) return true;

      for (const edge of incomingEdges.get(nodeId) || []) {
        if (dfs(edge.from.nodeId)) return true;
      }

      return false;
    };

    // Check from trigger
    const trigger = definition.nodes.find(n =>
      n.kind === 'manualTrigger' ||
      n.kind === 'webhookTrigger' ||
      n.kind === 'scheduleTrigger'
    );

    return trigger ? dfs(trigger.id) : false;
  }

  private buildAdjacencyList(edges: WorkflowEdge[]): Map<string, WorkflowEdge[]> {
    const adjacencyList = new Map<string, WorkflowEdge[]>();

    for (const edge of edges) {
      const existing = adjacencyList.get(edge.from.nodeId);
      if (!existing) {
        adjacencyList.set(edge.from.nodeId, [edge]);
      } else {
        existing.push(edge);
      }
    }

    return adjacencyList;
  }

  private buildIncomingEdges(edges: WorkflowEdge[]): Map<string, WorkflowEdge[]> {
    const incomingEdges = new Map<string, WorkflowEdge[]>();

    for (const edge of edges) {
      const existing = incomingEdges.get(edge.to.nodeId);
      if (!existing) {
        incomingEdges.set(edge.to.nodeId, [edge]);
      } else {
        existing.push(edge);
      }
    }

    return incomingEdges;
  }
}
