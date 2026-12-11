import { describe, it, expect } from 'vitest';
import { z } from 'zod';
import { collectReferences } from '@tinyflow/expressions';
import { NodeDefinition, NodeKind, WorkflowDefinition, WorkflowNode, WorkflowEdge } from '@tinyflow/schemas';
import { GraphValidator, findTriggerNodes, validateWorkflow } from '../graph.js';
import { NodeRegistry } from '../registry.js';

describe('GraphValidator', () => {
  const validator = new GraphValidator();

  const createNode = (id: string, kind: any = 'manualTrigger'): WorkflowNode => ({
    id,
    kind,
    config: {},
    position: { x: 0, y: 0 }
  });

  const createEdge = (id: string, fromId: string, toId: string): WorkflowEdge => ({
    id,
    from: { nodeId: fromId, port: 'default' },
    to: { nodeId: toId, port: 'default' }
  });

  it('should validate a simple linear workflow', () => {
    const definition: WorkflowDefinition = {
      schemaVersion: 1,
      id: 'wf-1',
      version: 1,
      nodes: [
        createNode('trigger', 'manualTrigger'),
        createNode('end', 'end')
      ],
      edges: [
        createEdge('edge-1', 'trigger', 'end')
      ]
    };

    const result = validator.validate(definition);
    expect(result.valid).toBe(true);
    expect(result.errors).toEqual([]);
  });

  it('should reject workflow with no trigger', () => {
    const definition: WorkflowDefinition = {
      schemaVersion: 1,
      id: 'wf-1',
      version: 1,
      nodes: [
        createNode('end', 'end')
      ],
      edges: []
    };

    const result = validator.validate(definition);
    expect(result.valid).toBe(false);
    expect(result.errors.some(e => e.code === 'NO_TRIGGER')).toBe(true);
  });

  it('should reject workflow with multiple triggers', () => {
    const definition: WorkflowDefinition = {
      schemaVersion: 1,
      id: 'wf-1',
      version: 1,
      nodes: [
        createNode('trigger1', 'manualTrigger'),
        createNode('trigger2', 'webhookTrigger'),
        createNode('end', 'end')
      ],
      edges: []
    };

    const result = validator.validate(definition);
    expect(result.valid).toBe(false);
    expect(result.errors.some(e => e.code === 'MULTIPLE_TRIGGERS')).toBe(true);
  });

  it('should reject workflow with incoming edge to trigger', () => {
    const definition: WorkflowDefinition = {
      schemaVersion: 1,
      id: 'wf-1',
      version: 1,
      nodes: [
        createNode('trigger', 'manualTrigger'),
        createNode('node1', 'end')
      ],
      edges: [
        createEdge('edge-1', 'node1', 'trigger')  // Wrong direction!
      ]
    };

    const result = validator.validate(definition);
    expect(result.valid).toBe(false);
    expect(result.errors.some(e => e.code === 'TRIGGER_HAS_INCOMING')).toBe(true);
  });

  it('should reject workflow with cycles', () => {
    const definition: WorkflowDefinition = {
      schemaVersion: 1,
      id: 'wf-1',
      version: 1,
      nodes: [
        createNode('trigger', 'manualTrigger'),
        createNode('node1', 'set'),
        createNode('node2', 'set')
      ],
      edges: [
        createEdge('edge-1', 'trigger', 'node1'),
        createEdge('edge-2', 'node1', 'node2'),
        createEdge('edge-3', 'node2', 'node1')  // Cycle!
      ]
    };

    const result = validator.validate(definition);
    expect(result.valid).toBe(false);
    expect(result.errors.some(e => e.code === 'CYCLE_DETECTED')).toBe(true);
  });

  it('should reject workflow with invalid edge reference', () => {
    const definition: WorkflowDefinition = {
      schemaVersion: 1,
      id: 'wf-1',
      version: 1,
      nodes: [
        createNode('trigger', 'manualTrigger')
      ],
      edges: [
        createEdge('edge-1', 'trigger', 'nonexistent')
      ]
    };

    const result = validator.validate(definition);
    expect(result.valid).toBe(false);
    expect(result.errors.some(e => e.code === 'INVALID_EDGE_TARGET')).toBe(true);
  });

  it('should reject an edge whose source node does not exist', () => {
    const definition: WorkflowDefinition = {
      schemaVersion: 1,
      id: 'wf-1',
      version: 1,
      nodes: [
        createNode('trigger', 'manualTrigger'),
        createNode('end', 'end')
      ],
      edges: [
        createEdge('edge-1', 'trigger', 'end'),
        createEdge('edge-2', 'nonexistent', 'end')
      ]
    };

    const result = validator.validate(definition);
    expect(result.valid).toBe(false);
    expect(result.errors).toContainEqual({
      code: 'INVALID_EDGE_SOURCE',
      message: 'Edge references non-existent source node nonexistent',
      edgeId: 'edge-2'
    });
  });

  it('should report an edge between two nodes that do not exist once per end, and nothing else', () => {
    const definition: WorkflowDefinition = {
      schemaVersion: 1,
      id: 'wf-1',
      version: 1,
      nodes: [
        createNode('trigger', 'manualTrigger')
      ],
      edges: [
        createEdge('edge-1', 'ghost-a', 'ghost-b')
      ]
    };

    const result = validator.validate(definition);
    expect(result.errors.map(e => e.code)).toEqual(['INVALID_EDGE_SOURCE', 'INVALID_EDGE_TARGET']);
  });

  it('should detect unreachable nodes', () => {
    const definition: WorkflowDefinition = {
      schemaVersion: 1,
      id: 'wf-1',
      version: 1,
      nodes: [
        createNode('trigger', 'manualTrigger'),
        createNode('node1', 'end'),
        createNode('isolated', 'end')  // Not connected
      ],
      edges: [
        createEdge('edge-1', 'trigger', 'node1')
      ]
    };

    const result = validator.validate(definition);
    expect(result.valid).toBe(false);
    expect(result.errors.some(e => e.code === 'UNREACHABLE_NODE')).toBe(true);
  });

  it('should compute topological sort correctly', () => {
    const definition: WorkflowDefinition = {
      schemaVersion: 1,
      id: 'wf-1',
      version: 1,
      nodes: [
        createNode('trigger', 'manualTrigger'),
        createNode('node1', 'set'),
        createNode('node2', 'set'),
        createNode('end', 'end')
      ],
      edges: [
        createEdge('e1', 'trigger', 'node1'),
        createEdge('e2', 'trigger', 'node2'),
        createEdge('e3', 'node1', 'end'),
        createEdge('e4', 'node2', 'end')
      ]
    };

    const sorted = validator.topologicalSort(definition);
    expect(sorted[0]).toBe('trigger');
    expect(sorted[sorted.length - 1]).toBe('end');
    expect(sorted.indexOf('trigger') < sorted.indexOf('node1')).toBe(true);
    expect(sorted.indexOf('trigger') < sorted.indexOf('node2')).toBe(true);
  });

  it('should sort a workflow that has an edge from a node that does not exist', () => {
    const definition: WorkflowDefinition = {
      schemaVersion: 1,
      id: 'wf-1',
      version: 1,
      nodes: [
        createNode('trigger', 'manualTrigger'),
        createNode('end', 'end')
      ],
      edges: [
        createEdge('e1', 'trigger', 'end'),
        createEdge('e2', 'nonexistent', 'trigger')
      ]
    };

    expect(validator.topologicalSort(definition)).toEqual(['trigger', 'end']);
  });

  const createPortEdge = (id: string, fromId: string, port: string, toId: string): WorkflowEdge => ({
    id,
    from: { nodeId: fromId, port },
    to: { nodeId: toId, port: 'default' }
  });

  it('should validate a branching workflow (If/Else)', () => {
    const definition: WorkflowDefinition = {
      schemaVersion: 1,
      id: 'wf-1',
      version: 1,
      nodes: [
        createNode('trigger', 'manualTrigger'),
        createNode('branch', 'ifElse'),
        createNode('true_path', 'log'),
        createNode('false_path', 'log'),
        createNode('true_end', 'end'),
        createNode('false_end', 'end')
      ],
      edges: [
        createEdge('e1', 'trigger', 'branch'),
        createPortEdge('e2', 'branch', 'true', 'true_path'),
        createPortEdge('e3', 'branch', 'false', 'false_path'),
        createEdge('e4', 'true_path', 'true_end'),
        createEdge('e5', 'false_path', 'false_end')
      ]
    };

    const result = validator.validate(definition);
    expect(result.errors).toEqual([]);
    expect(result.valid).toBe(true);
  });

  it('should reject branches that join again (more than one incoming edge)', () => {
    const definition: WorkflowDefinition = {
      schemaVersion: 1,
      id: 'wf-1',
      version: 1,
      nodes: [
        createNode('trigger', 'manualTrigger'),
        createNode('branch', 'ifElse'),
        createNode('true_path', 'log'),
        createNode('false_path', 'log'),
        createNode('end', 'end')
      ],
      edges: [
        createEdge('e1', 'trigger', 'branch'),
        createPortEdge('e2', 'branch', 'true', 'true_path'),
        createPortEdge('e3', 'branch', 'false', 'false_path'),
        createEdge('e4', 'true_path', 'end'),
        createEdge('e5', 'false_path', 'end')
      ]
    };

    const result = validator.validate(definition);
    expect(result.valid).toBe(false);
    expect(result.errors).toEqual([
      expect.objectContaining({ code: 'MULTIPLE_INCOMING_EDGES', nodeId: 'end', edgeId: 'e5' })
    ]);
  });

  it('should allow one node to fan out to several', () => {
    const definition: WorkflowDefinition = {
      schemaVersion: 1,
      id: 'wf-1',
      version: 1,
      nodes: [
        createNode('trigger', 'manualTrigger'),
        createNode('a', 'end'),
        createNode('b', 'end')
      ],
      edges: [
        createEdge('e1', 'trigger', 'a'),
        createEdge('e2', 'trigger', 'b')
      ]
    };

    expect(validator.validate(definition).valid).toBe(true);
  });

  it('should reject duplicate node ids', () => {
    const definition: WorkflowDefinition = {
      schemaVersion: 1,
      id: 'wf-1',
      version: 1,
      nodes: [
        createNode('trigger', 'manualTrigger'),
        createNode('end', 'end'),
        createNode('end', 'log')
      ],
      edges: [
        createEdge('e1', 'trigger', 'end')
      ]
    };

    const result = validator.validate(definition);
    expect(result.valid).toBe(false);
    expect(result.errors).toContainEqual(expect.objectContaining({ code: 'DUPLICATE_NODE_ID', nodeId: 'end' }));
  });

  it('should reject duplicate edge ids', () => {
    const definition: WorkflowDefinition = {
      schemaVersion: 1,
      id: 'wf-1',
      version: 1,
      nodes: [
        createNode('trigger', 'manualTrigger'),
        createNode('a', 'log'),
        createNode('end', 'end')
      ],
      edges: [
        createEdge('e1', 'trigger', 'a'),
        createEdge('e1', 'a', 'end')
      ]
    };

    const result = validator.validate(definition);
    expect(result.valid).toBe(false);
    expect(result.errors).toContainEqual(expect.objectContaining({ code: 'DUPLICATE_EDGE_ID', edgeId: 'e1' }));
  });

  it('should reject two nodes with the same name', () => {
    const definition: WorkflowDefinition = {
      schemaVersion: 1,
      id: 'wf-1',
      version: 1,
      nodes: [
        { ...createNode('trigger', 'manualTrigger'), name: 'start' },
        { ...createNode('a', 'log'), name: 'start' },
        createNode('end', 'end')
      ],
      edges: [
        createEdge('e1', 'trigger', 'a'),
        createEdge('e2', 'a', 'end')
      ]
    };

    const result = validator.validate(definition);
    expect(result.valid).toBe(false);
    expect(result.errors).toContainEqual(expect.objectContaining({ code: 'DUPLICATE_NODE_NAME', nodeId: 'a' }));
  });

  it('should not report unnamed nodes as duplicates', () => {
    const definition: WorkflowDefinition = {
      schemaVersion: 1,
      id: 'wf-1',
      version: 1,
      nodes: [
        createNode('trigger', 'manualTrigger'),
        createNode('a', 'log'),
        createNode('end', 'end')
      ],
      edges: [
        createEdge('e1', 'trigger', 'a'),
        createEdge('e2', 'a', 'end')
      ]
    };

    expect(validateWorkflow(definition).valid).toBe(true);
  });
});

describe('GraphValidator with a node registry', () => {
  const validator = new GraphValidator();

  // Stand-ins for the real nodes: @tinyflow/nodes depends on the engine, not the other way round.
  const TemplateConfig = z.object({ value: z.string().optional() }).strict();
  const templated = (kind: NodeKind, inputs: string[], outputs: string[]): NodeDefinition<z.infer<typeof TemplateConfig>> => ({
    kind,
    category: 'utility',
    configSchema: TemplateConfig,
    ports: { inputs, outputs },
    references: (config) => collectReferences(config.value),
    execute: async (_config, input) => ({ type: 'success', output: input, selectedPort: outputs[0] ?? null })
  });

  const registry = new NodeRegistry();
  registry.register(templated('manualTrigger', [], ['default']));
  registry.register(templated('set', ['default'], ['default']));
  registry.register(templated('ifElse', ['default'], ['true', 'false']));
  registry.register(templated('end', ['default'], []));

  const node = (id: string, kind: NodeKind, extra: Partial<WorkflowNode> = {}): WorkflowNode => ({
    id,
    kind,
    config: {},
    position: { x: 0, y: 0 },
    ...extra
  });

  const edge = (id: string, fromId: string, toId: string, fromPort = 'default', toPort = 'default'): WorkflowEdge => ({
    id,
    from: { nodeId: fromId, port: fromPort },
    to: { nodeId: toId, port: toPort }
  });

  const workflow = (nodes: WorkflowNode[], edges: WorkflowEdge[]): WorkflowDefinition => ({
    schemaVersion: 1,
    id: 'wf-1',
    version: 1,
    nodes,
    edges
  });

  it('should accept a workflow whose kinds, configs, ports, and references are all valid', () => {
    const definition = workflow(
      [
        node('trigger', 'manualTrigger', { name: 'start' }),
        node('shape', 'set', { name: 'shape', config: { value: '{{ nodes.start.output.id }}' } }),
        node('branch', 'ifElse', { config: { value: '{{ nodes.shape.output.ok == true && trigger.force != true }}' } }),
        node('yes', 'end', { config: { value: 'done by {{ nodes.start.output.user }} / {{ input.id }}' } }),
        node('no', 'end')
      ],
      [
        edge('e1', 'trigger', 'shape'),
        edge('e2', 'shape', 'branch'),
        edge('e3', 'branch', 'yes', 'true'),
        edge('e4', 'branch', 'no', 'false')
      ]
    );

    const result = validator.validate(definition, registry);
    expect(result.errors).toEqual([]);
    expect(result.valid).toBe(true);
  });

  it('should reject a node kind that has no implementation', () => {
    const definition = workflow(
      [node('trigger', 'manualTrigger'), node('call', 'httpRequest'), node('end', 'end')],
      [edge('e1', 'trigger', 'call'), edge('e2', 'call', 'end')]
    );

    const result = validator.validate(definition, registry);
    expect(result.valid).toBe(false);
    // Ports of an unknown kind cannot be checked, so there must be no follow-up noise.
    expect(result.errors).toEqual([expect.objectContaining({ code: 'UNKNOWN_NODE_KIND', nodeId: 'call' })]);
  });

  it('should reject a node whose config does not match its schema', () => {
    const definition = workflow(
      [node('trigger', 'manualTrigger'), node('end', 'end', { config: { valeu: 'typo' } })],
      [edge('e1', 'trigger', 'end')]
    );

    const result = validator.validate(definition, registry);
    expect(result.valid).toBe(false);
    expect(result.errors).toEqual([expect.objectContaining({ code: 'INVALID_NODE_CONFIG', nodeId: 'end' })]);
    expect(result.errors[0].message).toContain('valeu');
  });

  it('should reject a config whose template cannot be parsed', () => {
    const definition = workflow(
      [node('trigger', 'manualTrigger'), node('end', 'end', { config: { value: '{{ input. }}' } })],
      [edge('e1', 'trigger', 'end')]
    );

    const result = validator.validate(definition, registry);
    expect(result.errors).toEqual([expect.objectContaining({ code: 'INVALID_NODE_CONFIG', nodeId: 'end' })]);
  });

  it('should reject an edge that leaves a port the source node does not have', () => {
    const definition = workflow(
      [node('trigger', 'manualTrigger'), node('branch', 'ifElse'), node('end', 'end')],
      [edge('e1', 'trigger', 'branch'), edge('e2', 'branch', 'end', 'default')]
    );

    const result = validator.validate(definition, registry);
    expect(result.valid).toBe(false);
    expect(result.errors).toEqual([expect.objectContaining({ code: 'INVALID_SOURCE_PORT', edgeId: 'e2', nodeId: 'branch' })]);
    expect(result.errors[0].message).toContain('true, false');
  });

  it('should reject an edge that leaves a node without outputs', () => {
    const definition = workflow(
      [node('trigger', 'manualTrigger'), node('end', 'end'), node('after', 'end')],
      [edge('e1', 'trigger', 'end'), edge('e2', 'end', 'after')]
    );

    const result = validator.validate(definition, registry);
    expect(result.errors).toContainEqual(expect.objectContaining({ code: 'INVALID_SOURCE_PORT', edgeId: 'e2' }));
  });

  it('should reject an edge that enters a port the target node does not have', () => {
    const definition = workflow(
      [node('trigger', 'manualTrigger'), node('end', 'end')],
      [edge('e1', 'trigger', 'end', 'default', 'other')]
    );

    const result = validator.validate(definition, registry);
    expect(result.valid).toBe(false);
    expect(result.errors).toEqual([expect.objectContaining({ code: 'INVALID_TARGET_PORT', edgeId: 'e1', nodeId: 'end' })]);
  });

  it('should reject a reference to a node name that does not exist', () => {
    const definition = workflow(
      [node('trigger', 'manualTrigger'), node('end', 'end', { config: { value: '{{ nodes.ghost.output.x }}' } })],
      [edge('e1', 'trigger', 'end')]
    );

    const result = validator.validate(definition, registry);
    expect(result.valid).toBe(false);
    expect(result.errors).toEqual([expect.objectContaining({ code: 'INVALID_REFERENCE', nodeId: 'end' })]);
    expect(result.errors[0].message).toContain('nodes.ghost');
  });

  it('should reject a reference to a node that is not upstream', () => {
    const definition = workflow(
      [
        node('trigger', 'manualTrigger'),
        node('branch', 'ifElse'),
        node('left', 'end', { name: 'left' }),
        node('right', 'end', { config: { value: '{{ nodes.left.output.x }}' } })
      ],
      [edge('e1', 'trigger', 'branch'), edge('e2', 'branch', 'left', 'true'), edge('e3', 'branch', 'right', 'false')]
    );

    const result = validator.validate(definition, registry);
    expect(result.valid).toBe(false);
    expect(result.errors).toEqual([expect.objectContaining({ code: 'INVALID_REFERENCE', nodeId: 'right' })]);
    expect(result.errors[0].message).toMatch(/upstream/);
  });

  it('should reject a node that references its own output', () => {
    const definition = workflow(
      [node('trigger', 'manualTrigger'), node('end', 'end', { name: 'me', config: { value: '{{ nodes.me.output }}' } })],
      [edge('e1', 'trigger', 'end')]
    );

    const result = validator.validate(definition, registry);
    expect(result.errors).toEqual([expect.objectContaining({ code: 'INVALID_REFERENCE', nodeId: 'end' })]);
  });

  it('should reject a reference to a later node', () => {
    const definition = workflow(
      [
        node('trigger', 'manualTrigger'),
        node('early', 'set', { config: { value: '{{ nodes.late.output }}' } }),
        node('late', 'end', { name: 'late' })
      ],
      [edge('e1', 'trigger', 'early'), edge('e2', 'early', 'late')]
    );

    const result = validator.validate(definition, registry);
    expect(result.errors).toEqual([expect.objectContaining({ code: 'INVALID_REFERENCE', nodeId: 'early' })]);
  });

  it('should reject a reference to a node that is not upstream even when it has a default', () => {
    const definition = workflow(
      [
        node('trigger', 'manualTrigger'),
        node('branch', 'ifElse'),
        node('left', 'end', { name: 'left' }),
        node('right', 'end', { config: { value: '{{ nodes.left.output.x ?? 0 }}' } })
      ],
      [edge('e1', 'trigger', 'branch'), edge('e2', 'branch', 'left', 'true'), edge('e3', 'branch', 'right', 'false')]
    );

    const result = validator.validate(definition, registry);
    expect(result.valid).toBe(false);
    expect(result.errors).toEqual([expect.objectContaining({ code: 'INVALID_REFERENCE', nodeId: 'right' })]);
  });

  it('should reject a reference to an unknown node used as a default', () => {
    const definition = workflow(
      [node('trigger', 'manualTrigger'), node('end', 'end', { config: { value: '{{ input.x ?? nodes.ghost.output.x }}' } })],
      [edge('e1', 'trigger', 'end')]
    );

    const result = validator.validate(definition, registry);
    expect(result.errors).toEqual([expect.objectContaining({ code: 'INVALID_REFERENCE', nodeId: 'end' })]);
  });

  describe('retry of a node (decision F41)', () => {
    const http = { maxAttempts: 3, initialDelayMs: 1000, multiplier: 2, maxDelayMs: 60_000, jitter: 'full' as const, retryOn: ['timeout' as const, 'network' as const] };
    const retrying = new NodeRegistry();
    retrying.register(templated('manualTrigger', [], ['default']));
    retrying.register({ ...templated('httpRequest', ['default'], ['default']), defaultRetry: http });
    retrying.register(templated('end', ['default'], []));

    const withRetry = (retry: WorkflowNode['retry'], kind: NodeKind = 'httpRequest', config: Record<string, unknown> = {}) =>
      workflow(
        [node('trigger', 'manualTrigger'), node('call', kind, { retry, config }), node('end', 'end')],
        [edge('e1', 'trigger', 'call'), edge('e2', 'call', 'end')]
      );

    it('should accept a node without one, and one within the bounds', () => {
      expect(validator.validate(withRetry(undefined), retrying).errors).toEqual([]);
      expect(validator.validate(withRetry({}), retrying).errors).toEqual([]);
      expect(validator.validate(withRetry({ maxAttempts: 10, initialDelayMs: 100, multiplier: 1, maxDelayMs: 3_600_000, jitter: 'none', retryOn: ['unknown'] }), retrying).errors).toEqual([]);
    });

    it.each([
      ['more than ten attempts', { maxAttempts: 11 }, 'maxAttempts'],
      ['no attempt', { maxAttempts: 0 }, 'maxAttempts'],
      ['a first delay under 100 ms', { initialDelayMs: 10 }, 'initialDelayMs'],
      ['a first delay over an hour', { initialDelayMs: 3_600_001, maxDelayMs: 3_600_000 }, 'initialDelayMs'],
      ['a factor under 1', { multiplier: 0.5 }, 'multiplier'],
      ['a factor over 10', { multiplier: 11 }, 'multiplier'],
      ['a longest delay over an hour', { maxDelayMs: 3_600_001 }, 'maxDelayMs'],
      ['a jitter that does not exist', { jitter: 'equal' }, 'jitter'],
      ['a category that does not exist', { retryOn: ['flaky'] }, 'retryOn'],
      ['a category that no policy may retry on', { retryOn: ['abandoned'] }, 'retryOn']
    ])('should reject %s and name the node and the field', (_name, retry, field) => {
      const result = validator.validate(withRetry(retry), retrying);

      expect(result.valid).toBe(false);
      expect(result.errors).toEqual([expect.objectContaining({ code: 'INVALID_RETRY_POLICY', nodeId: 'call' })]);
      expect(result.errors[0].message).toContain(field);
      expect(result.errors[0].message).toContain('httpRequest');
    });

    it('should reject a first delay above the longest delay of the kind', () => {
      // 90 s is within the bounds; the longest delay of the kind is 60 s.
      const result = validator.validate(withRetry({ initialDelayMs: 90_000 }), retrying);

      expect(result.errors).toEqual([expect.objectContaining({ code: 'INVALID_RETRY_POLICY', nodeId: 'call' })]);
      expect(result.errors[0].message).toContain('initialDelayMs');
    });

    it('should hold a node of a kind without a policy of its own to the default policy', () => {
      const first = validator.validate(withRetry({ initialDelayMs: 90_000 }, 'set'), registry);
      const attempts = validator.validate(withRetry({ maxAttempts: 3, retryOn: ['unknown'] }, 'set'), registry);

      expect(first.errors).toEqual([expect.objectContaining({ code: 'INVALID_RETRY_POLICY', nodeId: 'call' })]);
      expect(attempts.errors).toEqual([]);
    });

    it('should report it next to a config that is invalid as well', () => {
      const result = validator.validate(withRetry({ maxAttempts: 11 }, 'httpRequest', { valeu: 'typo' }), retrying);

      expect(result.errors.map((error) => error.code).sort()).toEqual(['INVALID_NODE_CONFIG', 'INVALID_RETRY_POLICY']);
    });

    it('should say nothing about the retry of a kind that has no implementation', () => {
      const result = validator.validate(withRetry({ maxAttempts: 11 }), registry);

      expect(result.errors).toEqual([expect.objectContaining({ code: 'UNKNOWN_NODE_KIND', nodeId: 'call' })]);
    });

    it('should not check it without a registry', () => {
      expect(validator.validate(withRetry({ maxAttempts: 11 })).errors).toEqual([]);
    });
  });

  it('should be reachable through validateWorkflow', () => {
    const definition = workflow([node('trigger', 'manualTrigger'), node('call', 'httpRequest')], [edge('e1', 'trigger', 'call')]);

    expect(validateWorkflow(definition).valid).toBe(true);
    expect(validateWorkflow(definition, registry).valid).toBe(false);
  });
});

describe('findTriggerNodes', () => {
  const node = (id: string, kind: any): WorkflowNode => ({ id, kind, config: {}, position: { x: 0, y: 0 } });
  const definitionOf = (nodes: WorkflowNode[]): WorkflowDefinition => ({ schemaVersion: 1, id: 'wf-1', version: 1, nodes, edges: [] });

  it.each(['manualTrigger', 'webhookTrigger', 'scheduleTrigger'])('should find a %s node', (kind) => {
    const definition = definitionOf([node('log', 'log'), node('start', kind), node('end', 'end')]);

    expect(findTriggerNodes(definition)).toEqual([node('start', kind)]);
  });

  it('should find nothing in a definition without a trigger', () => {
    expect(findTriggerNodes(definitionOf([node('log', 'log'), node('end', 'end')]))).toEqual([]);
    expect(findTriggerNodes(definitionOf([]))).toEqual([]);
  });

  it('should find every trigger, in the order of the definition', () => {
    const definition = definitionOf([node('b', 'webhookTrigger'), node('log', 'log'), node('a', 'manualTrigger')]);

    expect(findTriggerNodes(definition).map((trigger) => trigger.id)).toEqual(['b', 'a']);
  });

  it('should agree with the validator about what a trigger is', () => {
    const validator = new GraphValidator();
    const codes = (nodes: WorkflowNode[]) => validator.validate(definitionOf(nodes)).errors.map((error) => error.code);

    expect(codes([node('end', 'end')])).toContain('NO_TRIGGER');
    expect(codes([node('a', 'manualTrigger'), node('b', 'scheduleTrigger')])).toContain('MULTIPLE_TRIGGERS');
  });
});
