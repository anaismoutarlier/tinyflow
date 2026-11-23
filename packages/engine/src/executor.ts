import { NodeExecutionContext, NodeResult } from '@tinyflow/schemas';
import { NodeRegistry } from './registry.js';

/**
 * Executes individual nodes given their configuration and input.
 * Does not handle database persistence or job queuing.
 */
export class NodeExecutor {
  constructor(private registry: NodeRegistry) {}

  async execute(
    nodeKind: string,
    config: unknown,
    input: unknown,
    context: NodeExecutionContext
  ): Promise<NodeResult> {
    const definition = this.registry.get(nodeKind as any);

    if (!definition) {
      throw new Error(`Unknown node kind: ${nodeKind}`);
    }

    // Validate config against node's schema
    const validatedConfig = definition.configSchema.parse(config);

    // Execute the node
    return definition.execute(validatedConfig, input, context);
  }
}
