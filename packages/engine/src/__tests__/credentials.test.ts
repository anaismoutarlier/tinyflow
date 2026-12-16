import { describe, it, expect } from 'vitest';
import { z } from 'zod';
import { collectReferences } from '@tinyflow/expressions';
import { KnownCredential, NodeDefinition, NodeKind, WorkflowDefinition, WorkflowNode, WorkflowEdge } from '@tinyflow/schemas';
import { GraphValidator, findCredentialNames, validateWorkflow } from '../graph.js';
import { NodeRegistry } from '../registry.js';

// Credentials in a definition (decisions C3, C4, F28, F29): where a workflow
// may name one, that the name is somebody's, and what the node says about
// where it would be sent.

describe('GraphValidator and the credentials a workflow names', () => {
  const validator = new GraphValidator();

  // Stand-ins for the real nodes: @tinyflow/nodes depends on the engine, not the other way round.
  const AnyConfig = z.record(z.unknown());
  const plain = (kind: NodeKind, inputs: string[], outputs: string[]): NodeDefinition<Record<string, unknown>> => ({
    kind,
    category: 'utility',
    configSchema: AnyConfig,
    ports: { inputs, outputs },
    references: (config) => collectReferences(config),
    execute: async (_config, input) => ({ type: 'success', output: input, selectedPort: outputs[0] ?? null })
  });

  /** What the stand-in for the HTTP node was asked about the credentials of a node. */
  const asked: Array<{ url: unknown; credentials: KnownCredential[] }> = [];

  const sender: NodeDefinition<Record<string, unknown>> = {
    ...plain('httpRequest', ['default'], ['default']),
    secretFields: ['headers.*', 'auth.token'],
    credentialProblems: (config, credentials) => {
      asked.push({ url: config.url, credentials: credentials.map((credential) => ({ ...credential })) });
      return credentials
        .filter((credential) => typeof config.url === 'string' && !credential.allowedHosts.some((host) => (config.url as string).includes(host)))
        .map((credential) => `credentials.${credential.name} may not be sent to ${String(config.url)}`);
    }
  };

  const registry = new NodeRegistry();
  registry.register(plain('manualTrigger', [], ['default']));
  registry.register(plain('set', ['default'], ['default']));
  registry.register(sender);
  registry.register(plain('end', ['default'], []));

  const node = (id: string, kind: NodeKind, extra: Partial<WorkflowNode> = {}): WorkflowNode => ({
    id,
    kind,
    config: {},
    position: { x: 0, y: 0 },
    ...extra
  });

  const edge = (id: string, fromId: string, toId: string): WorkflowEdge => ({
    id,
    from: { nodeId: fromId, port: 'default' },
    to: { nodeId: toId, port: 'default' }
  });

  /** trigger → call (httpRequest) → shape (set) → end, with the configs given. */
  const workflow = (call: Record<string, unknown>, shape: Record<string, unknown> = {}): WorkflowDefinition => ({
    schemaVersion: 1,
    id: 'wf-1',
    version: 1,
    nodes: [node('trigger', 'manualTrigger'), node('call', 'httpRequest', { config: call }), node('shape', 'set', { config: shape }), node('end', 'end')],
    edges: [edge('e1', 'trigger', 'call'), edge('e2', 'call', 'shape'), edge('e3', 'shape', 'end')]
  });

  const stripe: KnownCredential = { name: 'stripe_live', allowedHosts: ['api.stripe.com'] };
  const other: KnownCredential = { name: 'other', allowedHosts: ['example.org'] };

  describe('where a credential may stand', () => {
    it('accepts a reference in a field the node lists as secret', () => {
      const definition = workflow({ url: 'https://api.stripe.com/v1', headers: { Authorization: 'Bearer {{ credentials.stripe_live }}' } });

      expect(validator.validate(definition, registry).errors).toEqual([]);
    });

    it('accepts one under any key of a field listed with a star, and at a path listed outright', () => {
      const definition = workflow({
        headers: { 'X-Api-Key': '{{ credentials.a }}', 'x.dotted.name': '{{ credentials.b }}' },
        auth: { token: '{{ credentials.c }}' }
      });

      expect(validator.validate(definition, registry).errors).toEqual([]);
    });

    it.each([
      ['the URL', { url: 'https://api.stripe.com/{{ credentials.stripe_live }}' }, 'url'],
      ['the body', { body: { key: '{{ credentials.stripe_live }}' } }, 'body.key'],
      ['a list in the body', { body: ['a', { deep: ['{{ credentials.stripe_live }}'] }] }, 'body[1].deep[0]'],
      ['the query', { query: { key: '{{ credentials.stripe_live }}' } }, 'query.key'],
      ['the field itself rather than a key of it', { headers: 'Bearer {{ credentials.stripe_live }}' }, 'headers'],
      ['below a key of a secret field', { headers: { Authorization: { nested: '{{ credentials.stripe_live }}' } } }, 'headers.Authorization.nested'],
      ['beside the path listed outright', { auth: { user: '{{ credentials.stripe_live }}' } }, 'auth.user'],
      ['a field the node does not know', { anything: '{{ credentials.stripe_live }}' }, 'anything']
    ])('refuses one in %s', (_what, config, path) => {
      const result = validator.validate(workflow(config), registry, { credentials: [stripe] });

      expect(result.valid).toBe(false);
      expect(result.errors).toEqual([expect.objectContaining({ code: 'CREDENTIAL_NOT_ALLOWED', nodeId: 'call' })]);
      expect(result.errors[0].message).toContain('credentials.stripe_live');
      expect(result.errors[0].message).toContain(path);
      expect(result.errors[0].message).toMatch(/headers\.\*/);
    });

    it('refuses one in a node that takes no secret, and says that the node takes none', () => {
      const result = validator.validate(workflow({}, { fields: [{ name: 'key', value: '{{ credentials.stripe_live }}' }] }), registry, { credentials: [stripe] });

      expect(result.errors).toEqual([expect.objectContaining({ code: 'CREDENTIAL_NOT_ALLOWED', nodeId: 'shape' })]);
      expect(result.errors[0].message).toContain('fields[0].value');
      expect(result.errors[0].message).toMatch(/takes no credential/);
    });

    it('reports every place, and a place once however many credentials it names', () => {
      const result = validator.validate(
        workflow({ url: '{{ credentials.a }}{{ credentials.b }}', body: '{{ credentials.a }}', headers: { Authorization: '{{ credentials.a }}' } }),
        registry
      );

      expect(result.errors.map((error) => error.code)).toEqual(['CREDENTIAL_NOT_ALLOWED', 'CREDENTIAL_NOT_ALLOWED']);
      expect(result.errors[0].message).toContain('credentials.a');
      expect(result.errors[0].message).toContain('credentials.b');
    });

    it('does not take a key for a place: a key is never a template', () => {
      const result = validator.validate(workflow({ body: { '{{ credentials.stripe_live }}': 'x' } }), registry, { credentials: [] });

      expect(result.errors).toEqual([]);
    });

    it('does not take the escaped text or a property of the data for a reference', () => {
      const result = validator.validate(workflow({ url: '\\{{ credentials.stripe_live }}', body: '{{ input.credentials.stripe_live }}' }), registry, { credentials: [] });

      expect(result.errors).toEqual([]);
    });

    it('survives a config nested far deeper than any template is read', () => {
      let deep: unknown = '{{ credentials.stripe_live }}';
      for (let i = 0; i < 20_000; i++) deep = [deep];
      const definition = workflow({ body: deep });

      expect(findCredentialNames(definition)).toEqual(['stripe_live']);
      expect(validator.validate(definition, registry).errors.map((error) => error.code)).toContain('CREDENTIAL_NOT_ALLOWED');
    });
  });

  describe('whose credential it is', () => {
    const definition = workflow({
      url: 'https://api.stripe.com/v1',
      headers: { Authorization: 'Bearer {{ credentials.stripe_live }}', 'X-Other': '{{ credentials.missing }}', 'X-Again': '{{ credentials.missing }}' }
    });

    it('does not ask whether a credential exists when it is told of none', () => {
      expect(validator.validate(definition, registry).errors).toEqual([]);
      expect(validateWorkflow(definition, registry).valid).toBe(true);
    });

    it('refuses a name that is not among the credentials it is given, once for the node', () => {
      const result = validateWorkflow(definition, registry, { credentials: [stripe] });

      expect(result.valid).toBe(false);
      expect(result.errors).toEqual([expect.objectContaining({ code: 'CREDENTIAL_NOT_FOUND', nodeId: 'call' })]);
      expect(result.errors[0].message).toContain('credentials.missing');
      expect(result.errors[0].message).not.toContain('stripe_live');
    });

    it('refuses every name when it is given no credential at all', () => {
      const result = validateWorkflow(definition, registry, { credentials: [] });

      expect(result.errors.map((error) => error.code)).toEqual(['CREDENTIAL_NOT_FOUND', 'CREDENTIAL_NOT_FOUND']);
    });

    it('tells names apart by their capitals, as the database does', () => {
      const result = validateWorkflow(workflow({ headers: { a: '{{ credentials.Stripe_Live }}' } }), registry, { credentials: [stripe] });

      expect(result.errors).toEqual([expect.objectContaining({ code: 'CREDENTIAL_NOT_FOUND' })]);
    });

    it('is not misled by a credential called like a property of every object', () => {
      const result = validateWorkflow(workflow({ headers: { a: '{{ credentials.toString }}', b: '{{ credentials.hasOwnProperty }}' } }), registry, { credentials: [stripe] });

      expect(result.errors.map((error) => error.code)).toEqual(['CREDENTIAL_NOT_FOUND', 'CREDENTIAL_NOT_FOUND']);
    });

    it('does not report a missing credential for a place where none may stand: that place is the error', () => {
      const result = validateWorkflow(workflow({ url: '{{ credentials.missing }}' }), registry, { credentials: [] });

      expect(result.errors.map((error) => error.code)).toEqual(['CREDENTIAL_NOT_ALLOWED']);
    });
  });

  describe('where the node would send it', () => {
    it('hands the node its parsed config and the credentials it names, and reports what the node finds', () => {
      asked.length = 0;
      const definition = workflow({ url: 'https://example.com/hook', headers: { Authorization: 'Bearer {{ credentials.stripe_live }}', 'X-Key': '{{ credentials.other }}' } });

      const result = validateWorkflow(definition, registry, { credentials: [other, stripe, { name: 'unused', allowedHosts: ['example.com'] }] });

      expect(asked).toEqual([{ url: 'https://example.com/hook', credentials: [stripe, other] }]);
      expect(result.errors).toEqual([
        { code: 'CREDENTIAL_HOST_NOT_ALLOWED', message: 'credentials.stripe_live may not be sent to https://example.com/hook', nodeId: 'call' },
        { code: 'CREDENTIAL_HOST_NOT_ALLOWED', message: 'credentials.other may not be sent to https://example.com/hook', nodeId: 'call' }
      ]);
    });

    it('reports nothing when the node finds nothing', () => {
      const definition = workflow({ url: 'https://api.stripe.com/v1', headers: { Authorization: 'Bearer {{ credentials.stripe_live }}' } });

      expect(validateWorkflow(definition, registry, { credentials: [stripe] }).errors).toEqual([]);
    });

    it('asks the node about the credentials that exist only, and not at all when it is told of none', () => {
      asked.length = 0;
      const definition = workflow({ url: 'https://example.com', headers: { a: '{{ credentials.missing }}' } });

      expect(validateWorkflow(definition, registry, { credentials: [stripe] }).errors.map((error) => error.code)).toEqual(['CREDENTIAL_NOT_FOUND']);
      expect(validateWorkflow(definition, registry).errors).toEqual([]);
      expect(asked).toEqual([]);
    });

    it('does not ask a node that names no credential', () => {
      asked.length = 0;

      expect(validateWorkflow(workflow({ url: 'https://example.com' }), registry, { credentials: [stripe] }).errors).toEqual([]);
      expect(asked).toEqual([]);
    });
  });

  describe('findCredentialNames', () => {
    it('lists each name once, in the order of the alphabet', () => {
      const definition = workflow(
        { headers: { a: '{{ credentials.stripe_live }}', b: '{{ credentials.Zeta }}:{{ credentials.alpha }}', c: '{{ credentials.stripe_live }}' } },
        { fields: [{ name: 'k', value: '{{ credentials.in_a_set_node }}' }] }
      );

      expect(findCredentialNames(definition)).toEqual(['Zeta', 'alpha', 'in_a_set_node', 'stripe_live']);
    });

    it('lists none for a definition that names none', () => {
      expect(findCredentialNames(workflow({ url: 'https://example.com', body: '{{ input.credentials.x }}' }))).toEqual([]);
    });

    it('needs no registry, and passes over text that is no template', () => {
      const definition = workflow({ note: '{{ this is not an expression', headers: { a: '{{ credentials.stripe_live }}' } });

      expect(findCredentialNames(definition)).toEqual(['stripe_live']);
    });
  });
});
