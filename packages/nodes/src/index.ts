import { z } from 'zod';
import { NodeDefinition, NodeExecutionContext, NodeResult } from '@tinyflow/schemas';

// Config schemas
const ManualTriggerConfigSchema = z.object({});
type ManualTriggerConfig = z.infer<typeof ManualTriggerConfigSchema>;

const EndConfigSchema = z.object({});
type EndConfig = z.infer<typeof EndConfigSchema>;

const LogConfigSchema = z.object({
  message: z.string().optional(),
  fields: z.array(z.string()).optional()
});
type LogConfig = z.infer<typeof LogConfigSchema>;

const SetConfigSchema = z.object({
  fields: z.array(z.object({
    name: z.string(),
    value: z.unknown()
  }))
});
type SetConfig = z.infer<typeof SetConfigSchema>;

const IfElseConfigSchema = z.object({
  condition: z.union([z.string(), z.boolean()])
});
type IfElseConfig = z.infer<typeof IfElseConfigSchema>;

export const manualTriggerNode: NodeDefinition<ManualTriggerConfig> = {
  kind: 'manualTrigger',
  configSchema: ManualTriggerConfigSchema,
  ports: {
    inputs: [],
    outputs: ['default']
  },
  async execute(_config: ManualTriggerConfig, input: unknown, _context: NodeExecutionContext): Promise<NodeResult> {
    return {
      type: 'success',
      output: input,  // Pass through the trigger payload
      selectedPort: 'default'
    };
  }
};

export const endNode: NodeDefinition<EndConfig> = {
  kind: 'end',
  configSchema: EndConfigSchema,
  ports: {
    inputs: ['default'],
    outputs: []
  },
  async execute(_config: EndConfig, input: unknown, _context: NodeExecutionContext): Promise<NodeResult> {
    return {
      type: 'success',
      output: input,
      selectedPort: 'default'
    };
  }
};

export const logNode: NodeDefinition<LogConfig> = {
  kind: 'log',
  configSchema: LogConfigSchema,
  ports: {
    inputs: ['default'],
    outputs: ['default']
  },
  async execute(config: LogConfig, input: unknown, _context: NodeExecutionContext): Promise<NodeResult> {
    // In a real implementation, this would sanitize and log the message
    console.log('[LOG]', config.message || '', input);
    return {
      type: 'success',
      output: input,
      selectedPort: 'default'
    };
  }
};

export const setNode: NodeDefinition<SetConfig> = {
  kind: 'set',
  configSchema: SetConfigSchema,
  ports: {
    inputs: ['default'],
    outputs: ['default']
  },
  async execute(config: SetConfig, input: unknown, _context: NodeExecutionContext): Promise<NodeResult> {
    if (typeof input !== 'object' || input === null) {
      throw new Error('Set node expects object input');
    }

    const output = { ...input } as Record<string, unknown>;

    for (const { name, value } of config.fields) {
      output[name] = value;
    }

    return {
      type: 'success',
      output,
      selectedPort: 'default'
    };
  }
};

export const ifElseNode: NodeDefinition<IfElseConfig> = {
  kind: 'ifElse',
  configSchema: IfElseConfigSchema,
  ports: {
    inputs: ['default'],
    outputs: ['true', 'false']
  },
  async execute(config: IfElseConfig, input: unknown, _context: NodeExecutionContext): Promise<NodeResult> {
    // Simple boolean evaluation
    // In a real implementation, would parse expressions like {{ nodes.foo.output.value > 10 }}
    let conditionResult: boolean;

    if (typeof config.condition === 'boolean') {
      conditionResult = config.condition;
    } else if (typeof config.condition === 'string') {
      // For now, simple string -> boolean conversion
      conditionResult = config.condition.toLowerCase() === 'true' || config.condition === '1';
    } else {
      conditionResult = !!config.condition;
    }

    return {
      type: 'success',
      output: input,
      selectedPort: conditionResult ? 'true' : 'false'
    };
  }
};
