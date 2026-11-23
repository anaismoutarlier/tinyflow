import { describe, it, expect } from 'vitest';
import { NodeRegistry } from '@tinyflow/engine';
import {
  manualTriggerNode,
  endNode,
  logNode,
  setNode,
  ifElseNode
} from './index.js';

describe('Node Implementations', () => {
  const registry = new NodeRegistry();
  registry.register(manualTriggerNode);
  registry.register(endNode);
  registry.register(logNode);
  registry.register(setNode);
  registry.register(ifElseNode);

  const mockContext = {
    runId: 'run-1',
    nodeId: 'node-1',
    attempt: 1,
    idempotencyKey: 'key-1',
    signal: new AbortController().signal
  };

  it('manual trigger should pass through input', async () => {
    const result = await manualTriggerNode.execute({}, { foo: 'bar' }, mockContext);
    expect(result.type).toBe('success');
    expect(result.output).toEqual({ foo: 'bar' });
    expect(result.selectedPort).toBe('default');
  });

  it('end node should pass through input', async () => {
    const result = await endNode.execute({}, { status: 'completed' }, mockContext);
    expect(result.type).toBe('success');
    expect(result.output).toEqual({ status: 'completed' });
  });

  it('log node should pass through input unchanged', async () => {
    const result = await logNode.execute({ message: 'test log' }, { data: 'value' }, mockContext);
    expect(result.type).toBe('success');
    expect(result.output).toEqual({ data: 'value' });
  });

  it('set node should add fields to object', async () => {
    const result = await setNode.execute(
      {
        fields: [
          { name: 'newField', value: 'newValue' },
          { name: 'number', value: 42 }
        ]
      },
      { existing: 'value' },
      mockContext
    );

    expect(result.type).toBe('success');
    expect(result.output).toEqual({
      existing: 'value',
      newField: 'newValue',
      number: 42
    });
  });

  it('ifElse should select true branch when condition is true', async () => {
    const result = await ifElseNode.execute({ condition: true }, { data: 'test' }, mockContext);
    expect(result.type).toBe('success');
    expect(result.selectedPort).toBe('true');
  });

  it('ifElse should select false branch when condition is false', async () => {
    const result = await ifElseNode.execute({ condition: false }, { data: 'test' }, mockContext);
    expect(result.type).toBe('success');
    expect(result.selectedPort).toBe('false');
  });

  it('ifElse should parse string conditions', async () => {
    const trueResult = await ifElseNode.execute({ condition: 'true' }, {}, mockContext);
    expect(trueResult.selectedPort).toBe('true');

    const falseResult = await ifElseNode.execute({ condition: 'false' }, {}, mockContext);
    expect(falseResult.selectedPort).toBe('false');
  });

  it('node registry should contain all registered nodes', () => {
    expect(registry.has('manualTrigger')).toBe(true);
    expect(registry.has('end')).toBe(true);
    expect(registry.has('log')).toBe(true);
    expect(registry.has('set')).toBe(true);
    expect(registry.has('ifElse')).toBe(true);
  });

  it('node registry should return port metadata', () => {
    const setMeta = registry.getMetadata('set');
    expect(setMeta).toEqual({ inputs: ['default'], outputs: ['default'] });

    const ifElseMeta = registry.getMetadata('ifElse');
    expect(ifElseMeta).toEqual({ inputs: ['default'], outputs: ['true', 'false'] });
  });
});
