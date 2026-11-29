import { NodeDefinition, NodeKind } from '@tinyflow/schemas';

/**
 * Central registry for all available node implementations.
 * Nodes register their contract (config schema, ports, execute function) here.
 */
export class NodeRegistry {
  private nodes: Map<NodeKind, NodeDefinition> = new Map();

  register<T>(definition: NodeDefinition<T>): void {
    this.nodes.set(definition.kind, definition);
  }

  get(kind: NodeKind): NodeDefinition | undefined {
    return this.nodes.get(kind);
  }

  /** Like get(), for a kind that has not been validated yet (e.g. read from a stored workflow). */
  find(kind: string): NodeDefinition | undefined {
    return this.nodes.get(kind as NodeKind);
  }

  has(kind: NodeKind): boolean {
    return this.nodes.has(kind);
  }

  all(): NodeDefinition[] {
    return Array.from(this.nodes.values());
  }

  getMetadata(kind: NodeKind): { inputs: string[]; outputs: string[] } | null {
    const def = this.get(kind);
    return def ? def.ports : null;
  }
}

export const globalRegistry = new NodeRegistry();
