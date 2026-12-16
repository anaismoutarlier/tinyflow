import {
  KnownCredential,
  WorkflowDefinition,
  WorkflowNode,
  WorkflowEdge
} from '@tinyflow/schemas';
import { credentialNames, formatPath, type PathReference } from '@tinyflow/expressions';
import { formatConfigIssues } from './errors.js';
import { GraphPlanner } from './planner.js';
import { NodeRegistry } from './registry.js';
import { resolveRetryPolicy } from './retry.js';
import { sanitizeErrorMessage } from './sanitize.js';

export interface ValidationError {
  code: string;
  message: string;
  nodeId?: string;
  edgeId?: string;
}

export interface ValidationOptions {
  /**
   * The credentials of the workflow's owner. When given, a credential the
   * definition names must be one of them, and a node is asked whether a
   * destination written out in its config accepts it. When left out, neither
   * is checked: the caller does not know whose workflow this is.
   */
  credentials?: readonly KnownCredential[];
}

/**
 * Validates a workflow definition for correctness.
 * Rules:
 * - Exactly one trigger node
 * - Node ids, edge ids, and node names are unique
 * - Graph is acyclic
 * - All referenced nodes exist
 * - All nodes are reachable from trigger (or marked disconnected)
 * - Every node has at most one incoming edge (branches cannot join again)
 * - Every path terminates
 *
 * With a node registry, each node is also checked against its implementation:
 * - The node kind is implemented and the config matches its schema
 * - A node's retry is within the bounds of a retry policy
 * - Edges use ports the nodes declare
 * - {{ nodes.<name>.output }} references point at a named upstream node
 * - {{ credentials.<name> }} stands only in a field the node lists as secret
 *
 * With the owner's credentials as well:
 * - Every credential named exists
 * - A destination written out in a node's config is one the credential may be sent to
 */
export class GraphValidator {
  validate(definition: WorkflowDefinition, registry?: NodeRegistry, options: ValidationOptions = {}): { valid: boolean; errors: ValidationError[] } {
    const errors: ValidationError[] = [];

    // Check ids and names are unique
    const seenNodeIds = new Set<string>();
    const seenNodeNames = new Set<string>();
    for (const node of definition.nodes) {
      if (seenNodeIds.has(node.id)) {
        errors.push({ code: 'DUPLICATE_NODE_ID', message: `Node id ${node.id} is used more than once`, nodeId: node.id });
      }
      seenNodeIds.add(node.id);

      if (node.name !== undefined) {
        if (seenNodeNames.has(node.name)) {
          errors.push({ code: 'DUPLICATE_NODE_NAME', message: `Node name "${node.name}" is used more than once`, nodeId: node.id });
        }
        seenNodeNames.add(node.name);
      }
    }

    const seenEdgeIds = new Set<string>();
    for (const edge of definition.edges) {
      if (seenEdgeIds.has(edge.id)) {
        errors.push({ code: 'DUPLICATE_EDGE_ID', message: `Edge id ${edge.id} is used more than once`, edgeId: edge.id });
      }
      seenEdgeIds.add(edge.id);
    }

    // Check exactly one trigger
    const triggers = findTriggerNodes(definition);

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

    // Check no node has more than one incoming edge. A join would need the
    // engine to wait for (or rule out) every incoming branch before running
    // the node; Phase 1 does not do that, so the shape is rejected up front.
    const triggerIds = new Set(triggers.map((n: WorkflowNode) => n.id));
    const firstIncoming = new Map<string, WorkflowEdge>();
    for (const edge of definition.edges) {
      if (triggerIds.has(edge.to.nodeId)) continue; // already reported as TRIGGER_HAS_INCOMING
      if (firstIncoming.has(edge.to.nodeId)) {
        errors.push({
          code: 'MULTIPLE_INCOMING_EDGES',
          message: `Node ${edge.to.nodeId} has more than one incoming edge; branches cannot join again`,
          nodeId: edge.to.nodeId,
          edgeId: edge.id
        });
      } else {
        firstIncoming.set(edge.to.nodeId, edge);
      }
    }

    if (registry) {
      errors.push(...this.validateAgainstRegistry(definition, registry, options));
    }

    return {
      valid: errors.length === 0,
      errors
    };
  }

  /**
   * Checks every node and edge against the node implementations, so that a
   * workflow which cannot run is rejected when it is saved rather than when
   * a run reaches the broken node.
   */
  private validateAgainstRegistry(definition: WorkflowDefinition, registry: NodeRegistry, options: ValidationOptions): ValidationError[] {
    const errors: ValidationError[] = [];
    const planner = new GraphPlanner();

    const credentialsByName = options.credentials ? new Map(options.credentials.map((credential) => [credential.name, credential])) : undefined;

    const nodesById = new Map<string, WorkflowNode>();
    const nodesByName = new Map<string, WorkflowNode>();
    for (const node of definition.nodes) {
      if (!nodesById.has(node.id)) nodesById.set(node.id, node);
      if (node.name !== undefined && !nodesByName.has(node.name)) nodesByName.set(node.name, node);
    }

    for (const node of definition.nodes) {
      const implementation = registry.find(node.kind);
      if (!implementation) {
        errors.push({ code: 'UNKNOWN_NODE_KIND', message: `Node kind "${node.kind}" is not implemented`, nodeId: node.id });
        continue;
      }

      // The definition's schema only checks the shape of a retry, so that a draft can be saved
      const retry = resolveRetryPolicy(implementation.defaultRetry, node.retry);
      if (!retry.ok) {
        errors.push({ code: 'INVALID_RETRY_POLICY', message: `Invalid retry policy for ${node.kind} node: ${retry.message}`, nodeId: node.id });
      }

      // Read from the config as it is stored, so that a field the node's schema would drop is not passed over
      const secretFields = implementation.secretFields ?? [];
      const named: string[] = [];
      for (const use of findCredentialUses(node.config)) {
        if (secretFields.some((field) => matchesField(field, use.path))) {
          for (const name of use.names) {
            if (!named.includes(name)) named.push(name);
          }
          continue;
        }

        const accepted = secretFields.length > 0 ? `a ${node.kind} node accepts a credential only in ${secretFields.join(', ')}` : `a ${node.kind} node takes no credential`;
        errors.push({
          code: 'CREDENTIAL_NOT_ALLOWED',
          message: `${use.names.map((name) => `credentials.${name}`).join(', ')} cannot be used in ${formatConfigPath(use.path)}: ${accepted}`,
          nodeId: node.id
        });
      }

      // Asked only about a credential that stands where one may: elsewhere the place is the error
      const known: KnownCredential[] = [];
      if (credentialsByName) {
        for (const name of named) {
          const credential = credentialsByName.get(name);
          if (credential) {
            known.push(credential);
          } else {
            errors.push({
              code: 'CREDENTIAL_NOT_FOUND',
              message: `credentials.${name} cannot be resolved: you have no credential named "${name}"`,
              nodeId: node.id
            });
          }
        }
      }

      const parsed = implementation.configSchema.safeParse(node.config);
      if (!parsed.success) {
        errors.push({
          code: 'INVALID_NODE_CONFIG',
          message: `Invalid config for ${node.kind} node: ${formatConfigIssues(parsed.error.issues)}`,
          nodeId: node.id
        });
        continue;
      }

      let references: PathReference[];
      try {
        references = implementation.references ? implementation.references(parsed.data) : [];
      } catch (error) {
        // A template the node's schema let through but that cannot be parsed
        errors.push({
          code: 'INVALID_NODE_CONFIG',
          message: `Invalid config for ${node.kind} node: ${sanitizeErrorMessage(error)}`,
          nodeId: node.id
        });
        continue;
      }

      // Walked only for a node that refers to another one: most nodes do not
      let upstream: Set<string> | undefined;
      const reported = new Set<string>();
      for (const reference of references) {
        if (reference.root !== 'nodes') continue;

        const name = String(reference.segments[0]);
        if (reported.has(name)) continue;

        const target = nodesByName.get(name);
        let problem: string | null = null;
        if (!target) {
          problem = `no node is named "${name}"`;
        } else if (target.id === node.id) {
          problem = 'a node cannot read its own output';
        } else if (!(upstream ??= planner.ancestors(definition, node.id)).has(target.id)) {
          problem = `node "${name}" is not upstream of this node, so it has no output when this node runs`;
        }

        if (problem) {
          reported.add(name);
          errors.push({
            code: 'INVALID_REFERENCE',
            message: `Reference ${formatPath(reference.root, reference.segments)} cannot be resolved: ${problem}`,
            nodeId: node.id
          });
        }
      }

      if (known.length > 0 && implementation.credentialProblems) {
        for (const message of implementation.credentialProblems(parsed.data, known)) {
          errors.push({ code: 'CREDENTIAL_HOST_NOT_ALLOWED', message, nodeId: node.id });
        }
      }
    }

    for (const edge of definition.edges) {
      const source = nodesById.get(edge.from.nodeId);
      const sourcePorts = source ? registry.find(source.kind)?.ports.outputs : undefined;
      if (source && sourcePorts && !sourcePorts.includes(edge.from.port)) {
        errors.push({
          code: 'INVALID_SOURCE_PORT',
          message: `${source.kind} node has no output port "${edge.from.port}" (${describePorts(sourcePorts)})`,
          nodeId: source.id,
          edgeId: edge.id
        });
      }

      const target = nodesById.get(edge.to.nodeId);
      const targetPorts = target ? registry.find(target.kind)?.ports.inputs : undefined;
      if (target && targetPorts && !targetPorts.includes(edge.to.port)) {
        errors.push({
          code: 'INVALID_TARGET_PORT',
          message: `${target.kind} node has no input port "${edge.to.port}" (${describePorts(targetPorts)})`,
          nodeId: target.id,
          edgeId: edge.id
        });
      }
    }

    return errors;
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
      // An edge from a node that does not exist leads nowhere (validate() reports it)
      edges.get(edge.from.nodeId)?.add(edge.to.nodeId);
    }

    // Find trigger
    const trigger = findTriggerNodes(definition)[0];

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
      // An edge from a node that does not exist cannot be part of a cycle; it is reported as INVALID_EDGE_SOURCE
      adjacencyList.get(edge.from.nodeId)?.add(edge.to.nodeId);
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

function describePorts(ports: string[]): string {
  return ports.length > 0 ? `available: ${ports.join(', ')}` : 'it has none';
}

const TRIGGER_KINDS: ReadonlySet<string> = new Set(['manualTrigger', 'webhookTrigger', 'scheduleTrigger']);

/**
 * The trigger nodes of a definition, in the order they appear in it. A valid
 * workflow has exactly one, and a run starts there.
 */
export function findTriggerNodes(definition: WorkflowDefinition): WorkflowNode[] {
  return definition.nodes.filter((n: WorkflowNode) => TRIGGER_KINDS.has(n.kind));
}

/**
 * The names of the credentials a definition refers to, wherever it does: each
 * once, sorted. It needs no registry, so it reads a version that was stored
 * long ago as it reads a draft (decisions F29, C11).
 */
export function findCredentialNames(definition: WorkflowDefinition): string[] {
  const names = new Set<string>();
  for (const node of definition.nodes) {
    for (const use of findCredentialUses(node.config)) {
      for (const name of use.names) names.add(name);
    }
  }
  return [...names].sort();
}

type ConfigPath = Array<string | number>;

interface CredentialUse {
  /** Where the text stands: the keys and indexes from the config down. */
  path: ConfigPath;
  /** The credentials the text names, each once, in the order it names them. */
  names: string[];
}

/**
 * Every text in a node's config that names a credential, in the order of the
 * config. A key is never a template, and a text that is no template names
 * nothing: the node's own schema reports that one.
 *
 * It walks without recursion and to any depth. A definition comes from a
 * request, and a credential nested deeper than a template is ever rendered
 * must still be found by the rules that ask whether a workflow names it.
 */
function findCredentialUses(config: unknown): CredentialUse[] {
  interface Place {
    value: unknown;
    key?: string | number;
    parent?: Place;
  }

  const uses: CredentialUse[] = [];
  const pending: Place[] = [{ value: config }];

  for (let place = pending.pop(); place !== undefined; place = pending.pop()) {
    const { value } = place;

    if (typeof value === 'string') {
      const names = namedIn(value);
      if (names.length === 0) continue;

      const path: ConfigPath = [];
      for (let at: Place | undefined = place; at?.key !== undefined; at = at.parent) path.push(at.key);
      uses.push({ path: path.reverse(), names });
    } else if (Array.isArray(value)) {
      for (let index = value.length - 1; index >= 0; index--) {
        pending.push({ value: value[index], key: index, parent: place });
      }
    } else if (typeof value === 'object' && value !== null) {
      const keys = Object.keys(value);
      for (let index = keys.length - 1; index >= 0; index--) {
        pending.push({ value: (value as Record<string, unknown>)[keys[index]], key: keys[index], parent: place });
      }
    }
  }

  return uses;
}

function namedIn(text: string): string[] {
  if (!text.includes('{{')) return [];
  try {
    return [...new Set(credentialNames(text))];
  } catch {
    return [];
  }
}

/** Whether a path of a config is the one a secret field names: key for key, `*` standing for any key. */
function matchesField(field: string, path: ConfigPath): boolean {
  const keys = field.split('.');
  return keys.length === path.length && keys.every((key, index) => typeof path[index] === 'string' && (key === '*' || key === path[index]));
}

function formatConfigPath(path: ConfigPath): string {
  let text = '';
  for (const key of path) {
    if (typeof key === 'number') text += `[${key}]`;
    else if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) text += text === '' ? key : `.${key}`;
    else text += `[${JSON.stringify(key)}]`;
  }
  return text;
}

export function validateWorkflow(definition: WorkflowDefinition, registry?: NodeRegistry, options?: ValidationOptions): { valid: boolean; errors: ValidationError[] } {
  const validator = new GraphValidator();
  return validator.validate(definition, registry, options);
}
