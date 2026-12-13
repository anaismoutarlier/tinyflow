import { describe, it, expect } from 'vitest';
import {
  DEFAULT_RETRY_POLICY,
  ErrorCategorySchema,
  NodeResultSchema,
  RetryableCategorySchema,
  RetryOverrideSchema,
  RetryPolicySchema,
  StepStatusSchema,
  TRANSIENT_ERROR_CATEGORIES,
  WorkflowDefinitionSchema,
  WorkflowNodeSchema,
  WorkflowEdgeSchema
} from '../workflow.js';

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

  describe('error categories (decisions F17, F37)', () => {
    it('names the thirteen categories an attempt can fail with', () => {
      expect(ErrorCategorySchema.options).toEqual([
        'timeout',
        'network',
        'rate_limited',
        'server_error',
        'client_error',
        'validation',
        'configuration',
        'refused',
        'too_large',
        'canceled',
        'unknown',
        'abandoned',
        'expired'
      ]);
    });

    it('counts four of them as transient', () => {
      expect(TRANSIENT_ERROR_CATEGORIES).toEqual(['timeout', 'network', 'rate_limited', 'server_error']);
    });

    it('lets a policy retry on every category but canceled, abandoned, and expired (decision F39)', () => {
      expect(RetryableCategorySchema.options).toEqual(ErrorCategorySchema.options.filter((c) => !['canceled', 'abandoned', 'expired'].includes(c)));
    });
  });

  describe('retry policy (decision F17)', () => {
    const policy = { maxAttempts: 3, initialDelayMs: 1000, multiplier: 2, maxDelayMs: 60_000, jitter: 'full', retryOn: ['timeout', 'network'] };
    const HOUR = 3_600_000;

    it('accepts a complete policy', () => {
      expect(RetryPolicySchema.safeParse(policy).success).toBe(true);
      expect(RetryPolicySchema.safeParse({ ...policy, jitter: 'none', retryOn: [] }).success).toBe(true);
    });

    it('accepts the bounds themselves', () => {
      expect(RetryPolicySchema.safeParse({ ...policy, maxAttempts: 1, initialDelayMs: 100, multiplier: 1, maxDelayMs: 100 }).success).toBe(true);
      expect(RetryPolicySchema.safeParse({ ...policy, maxAttempts: 10, initialDelayMs: HOUR, multiplier: 10, maxDelayMs: HOUR }).success).toBe(true);
    });

    it.each([
      ['no attempt', { maxAttempts: 0 }],
      ['more than ten attempts', { maxAttempts: 11 }],
      ['a fraction of an attempt', { maxAttempts: 2.5 }],
      ['a first delay under 100 ms', { initialDelayMs: 99 }],
      ['a first delay over an hour', { initialDelayMs: HOUR + 1, maxDelayMs: HOUR }],
      ['a fraction of a millisecond', { initialDelayMs: 100.5 }],
      ['a factor under 1', { multiplier: 0.5 }],
      ['a factor over 10', { multiplier: 10.5 }],
      ['a longest delay over an hour', { maxDelayMs: HOUR + 1 }],
      ['a first delay above the longest delay', { initialDelayMs: 5000, maxDelayMs: 4000 }],
      ['a jitter it does not know', { jitter: 'equal' }],
      ['a category it does not know', { retryOn: ['flaky'] }],
      ['the category canceled', { retryOn: ['canceled'] }],
      ['the category abandoned', { retryOn: ['abandoned'] }],
      ['the category expired', { retryOn: ['expired'] }]
    ])('rejects %s', (_name, change) => {
      expect(RetryPolicySchema.safeParse({ ...policy, ...change }).success).toBe(false);
    });

    it('rejects a policy with a field missing', () => {
      const { retryOn: _retryOn, ...rest } = policy;
      expect(RetryPolicySchema.safeParse(rest).success).toBe(false);
    });

    it('has a default for the kinds that state none: one attempt, so no retry', () => {
      expect(DEFAULT_RETRY_POLICY).toEqual({
        maxAttempts: 1,
        initialDelayMs: 1000,
        multiplier: 2,
        maxDelayMs: 60_000,
        jitter: 'full',
        retryOn: ['timeout', 'network', 'rate_limited', 'server_error']
      });
      expect(RetryPolicySchema.safeParse(DEFAULT_RETRY_POLICY).success).toBe(true);
    });

    describe('what a node states over the default of its kind', () => {
      it('may be any part of a policy', () => {
        expect(RetryOverrideSchema.safeParse({}).success).toBe(true);
        expect(RetryOverrideSchema.safeParse({ maxAttempts: 5 }).success).toBe(true);
        expect(RetryOverrideSchema.safeParse({ retryOn: ['unknown'], jitter: 'none' }).success).toBe(true);
        expect(RetryOverrideSchema.safeParse(policy).success).toBe(true);
      });

      it.each([
        ['more than ten attempts', { maxAttempts: 11 }],
        ['a first delay under 100 ms', { initialDelayMs: 50 }],
        ['a factor over 10', { multiplier: 11 }],
        ['a longest delay over an hour', { maxDelayMs: HOUR + 1 }],
        ['the category abandoned', { retryOn: ['abandoned'] }],
        ['a field it does not know', { maxAttempt: 2 }]
      ])('is held to the bounds: rejects %s', (_name, override) => {
        expect(RetryOverrideSchema.safeParse(override).success).toBe(false);
      });
    });
  });

  describe('retry of a node (decisions F5, F41)', () => {
    const base = {
      id: '550e8400-e29b-41d4-a716-446655440001',
      kind: 'set' as const,
      config: {},
      position: { x: 0, y: 0 }
    };

    it('is optional, and kept when given', () => {
      const retry = { maxAttempts: 4, retryOn: ['timeout'] };

      expect(WorkflowNodeSchema.parse(base)).not.toHaveProperty('retry');
      expect(WorkflowNodeSchema.parse({ ...base, retry }).retry).toEqual(retry);
      expect(WorkflowNodeSchema.parse({ ...base, retry: {} }).retry).toEqual({});
    });

    it('is checked for its shape only: a draft out of bounds can be saved', () => {
      const retry = { maxAttempts: 500, initialDelayMs: 1, multiplier: 0, maxDelayMs: -1, jitter: 'equal', retryOn: ['flaky'] };

      expect(WorkflowNodeSchema.safeParse({ ...base, retry }).success).toBe(true);
    });

    it.each([
      ['a retry that is no object', 'always'],
      ['a count that is no number', { maxAttempts: 'three' }],
      ['a jitter that is no string', { jitter: true }],
      ['categories that are no list', { retryOn: 'timeout' }],
      ['a category that is no string', { retryOn: [5] }],
      ['a field it does not know', { maxAttempt: 2 }]
    ])('rejects %s', (_name, retry) => {
      expect(WorkflowNodeSchema.safeParse({ ...base, retry }).success).toBe(false);
    });
  });

  describe('a step that waits (decision F21)', () => {
    it('has a status of its own', () => {
      expect(StepStatusSchema.options).toEqual(['pending', 'running', 'waiting', 'succeeded', 'failed_retryable', 'failed_terminal', 'skipped']);
    });

    it('is asked for by a node with its output, and a delay or a time', () => {
      const until = new Date('2026-12-24T18:00:00Z');

      expect(NodeResultSchema.safeParse({ type: 'wait', output: { order: 7 }, delayMs: 90_000 }).success).toBe(true);
      expect(NodeResultSchema.safeParse({ type: 'wait', output: null, delayMs: 0 }).success).toBe(true);
      expect(NodeResultSchema.safeParse({ type: 'wait', output: { order: 7 }, resumeAt: until }).success).toBe(true);
    });

    it.each([
      ['neither a delay nor a time', { type: 'wait', output: {} }],
      ['a delay below zero', { type: 'wait', output: {}, delayMs: -1 }],
      ['a delay that is no number', { type: 'wait', output: {}, delayMs: '5m' }],
      ['a time that is no date', { type: 'wait', output: {}, resumeAt: '2026-12-24T18:00:00Z' }]
    ])('rejects %s', (_name, result) => {
      expect(NodeResultSchema.safeParse(result).success).toBe(false);
    });
  });
});
