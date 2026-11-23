import { describe, it, expect } from 'vitest';
import { GraphValidator, validateWorkflow } from './graph.js';
import { WorkflowDefinition, WorkflowNode, WorkflowEdge } from '@tinyflow/schemas';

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
        createNode('end', 'end')
      ],
      edges: [
        createEdge('e1', 'trigger', 'branch'),
        createEdge('e2', 'branch', 'true_path'),
        createEdge('e3', 'branch', 'false_path'),
        createEdge('e4', 'true_path', 'end'),
        createEdge('e5', 'false_path', 'end')
      ]
    };

    const result = validator.validate(definition);
    expect(result.valid).toBe(true);
  });
});
