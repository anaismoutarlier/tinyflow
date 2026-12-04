import { describe, it, expect } from 'vitest';
import { WorkflowDefinitionSchema, WorkflowNodeSchema, WorkflowEdgeSchema } from '../workflow.js';

describe('Workflow Schemas', () => {
  it('should validate a simple workflow definition', () => {
    const workflow = {
      schemaVersion: 1,
      id: '550e8400-e29b-41d4-a716-446655440000',
      version: 1,
      nodes: [
        {
          id: '550e8400-e29b-41d4-a716-446655440001',
          kind: 'manualTrigger' as const,
          config: {},
          position: { x: 0, y: 0 }
        },
        {
          id: '550e8400-e29b-41d4-a716-446655440002',
          kind: 'end' as const,
          config: {},
          position: { x: 100, y: 100 }
        }
      ],
      edges: [
        {
          id: '550e8400-e29b-41d4-a716-446655440003',
          from: { nodeId: '550e8400-e29b-41d4-a716-446655440001', port: 'default' },
          to: { nodeId: '550e8400-e29b-41d4-a716-446655440002', port: 'default' }
        }
      ]
    };

    const result = WorkflowDefinitionSchema.safeParse(workflow);
    expect(result.success).toBe(true);
  });

  it('should reject workflow with invalid schema version', () => {
    const workflow = {
      schemaVersion: 2,
      id: '550e8400-e29b-41d4-a716-446655440000',
      version: 1,
      nodes: [],
      edges: []
    };

    const result = WorkflowDefinitionSchema.safeParse(workflow);
    expect(result.success).toBe(false);
  });

  it('should reject workflow with invalid node kind', () => {
    const workflow = {
      schemaVersion: 1,
      id: '550e8400-e29b-41d4-a716-446655440000',
      version: 1,
      nodes: [
        {
          id: '550e8400-e29b-41d4-a716-446655440001',
          kind: 'invalidNode',
          config: {},
          position: { x: 0, y: 0 }
        }
      ],
      edges: []
    };

    const result = WorkflowDefinitionSchema.safeParse(workflow);
    expect(result.success).toBe(false);
  });

  it('should reject workflow with invalid UUID', () => {
    const workflow = {
      schemaVersion: 1,
      id: 'not-a-uuid',
      version: 1,
      nodes: [],
      edges: []
    };

    const result = WorkflowDefinitionSchema.safeParse(workflow);
    expect(result.success).toBe(false);
  });

  it('should validate Set node with field mapping config', () => {
    const node = {
      id: '550e8400-e29b-41d4-a716-446655440001',
      kind: 'set' as const,
      config: {
        fields: [
          { name: 'name', value: '{{ trigger.name }}' },
          { name: 'email', value: '{{ trigger.email }}' }
        ]
      },
      position: { x: 0, y: 0 }
    };

    const result = WorkflowNodeSchema.safeParse(node);
    expect(result.success).toBe(true);
  });

  it('should validate If/Else node with condition', () => {
    const node = {
      id: '550e8400-e29b-41d4-a716-446655440001',
      kind: 'ifElse' as const,
      config: {
        condition: '{{ trigger.priority === "high" }}'
      },
      position: { x: 0, y: 0 }
    };

    const result = WorkflowNodeSchema.safeParse(node);
    expect(result.success).toBe(true);
  });

  describe('node name (referenced by expressions as nodes.<name>.output)', () => {
    const base = {
      id: '550e8400-e29b-41d4-a716-446655440001',
      kind: 'set' as const,
      config: {},
      position: { x: 0, y: 0 }
    };

    it('is optional', () => {
      expect(WorkflowNodeSchema.safeParse(base).success).toBe(true);
    });

    it.each(['fetchCustomer', '_private', 'step_2', 'A'])('accepts the identifier %s', (name) => {
      expect(WorkflowNodeSchema.safeParse({ ...base, name }).success).toBe(true);
    });

    it.each(['', '2fast', 'has space', 'dash-ed', 'dot.ted', '__proto__', 'constructor', 'prototype', 'x'.repeat(65)])(
      'rejects the name %j',
      (name) => {
        expect(WorkflowNodeSchema.safeParse({ ...base, name }).success).toBe(false);
      }
    );

    it('rejects a non-string name', () => {
      expect(WorkflowNodeSchema.safeParse({ ...base, name: 5 }).success).toBe(false);
    });
  });
});
