import { afterAll, beforeAll, beforeEach, describe, it, expect } from "vitest";
import { NodeRegistry, validateWorkflow } from "@tinyflow/engine";
import { TinyFlowError, type CredentialResolver, type KnownCredential, type NodeDefinition, type WorkflowDefinition } from "@tinyflow/schemas";
import { createHttpRequestNode, httpRequestNode, type HttpRequestConfig } from "../httpRequest.js";
import { registerBuiltinNodes } from "../index.js";
import type { ResolvedAddress } from "../httpClient.js";
import { json, startTestServer, type TestServer } from "./http-test-server.js";
import { runError, runOk } from "./test-helpers.js";

// Credentials in the HTTP Request node (decisions C3, C4, C8, F28, F30). The
// node names a credential and asks for its secret when it sends; whether the
// credential exists and whether the destination may have it is the answer of
// the resolver, which the worker provides. Here a stand-in answers.

const SECRET = "sk_live_51Hx9aQ2eZvKYlo2C";
const OTHER_SECRET = "whsec_Zm9vYmFyYmF6cXV4";

const NAMES: Record<string, ResolvedAddress[]> = {
	"api.test": [{ address: "127.0.0.1", family: 4 }],
	"other.test": [{ address: "127.0.0.1", family: 4 }],
};

interface Failure {
	code?: string;
	category?: string;
	message: string;
}

let server: TestServer;
let node: NodeDefinition<HttpRequestConfig>;

beforeAll(async () => {
	server = await startTestServer();
	node = createHttpRequestNode({
		allowedPrivateHosts: [server.host, `api.test:${server.port}`, `other.test:${server.port}`],
		resolve: async (hostname) => NAMES[hostname] ?? [],
	});
});

afterAll(async () => {
	await server.close();
});

beforeEach(() => {
	server.reset();
});

interface Vault {
	/** Every question the node asked, in order: the name and the URL it was about to call. */
	asked: Array<{ name: string; url: string }>;
	resolver: CredentialResolver;
}

/** A resolver that knows these secrets and refuses the hosts given, as the worker would. */
function vault(secrets: Record<string, string> = { stripe_live: SECRET, webhook: OTHER_SECRET }, refusedHosts: string[] = []): Vault {
	const asked: Vault["asked"] = [];
	return {
		asked,
		resolver: {
			async resolve(name, destination) {
				asked.push({ name, url: destination.href });
				if (!Object.prototype.hasOwnProperty.call(secrets, name)) {
					throw new TinyFlowError("CREDENTIAL_NOT_FOUND", `credentials.${name} was not found`, { category: "configuration" });
				}
				if (refusedHosts.includes(destination.host)) {
					throw new TinyFlowError("CREDENTIAL_HOST_NOT_ALLOWED", `credentials.${name} is not sent to ${destination.host}`, { category: "refused" });
				}
				return secrets[name];
			},
		},
	};
}

const send = (config: unknown, credentials: Vault, input: unknown = {}) => runOk(node, config, input, { context: { credentials: credentials.resolver } });
const failure = async (config: unknown, credentials: Vault, input: unknown = {}) => (await runError(node, config, input, { context: { credentials: credentials.resolver } })) as Failure;

/** Answers 302 to `location` for `/start`, and 200 for anything else. */
function redirectTo(location: () => string, status = 302): void {
	server.handle((request, response) => {
		if (request.url === "/start") {
			response.writeHead(status, { location: location() });
			response.end();
			return;
		}
		json(response, 200, { ok: true });
	});
}

describe("httpRequest node — credentials", () => {
	it("accepts a credential in the values of its headers, and nowhere else (decision F28)", () => {
		expect(httpRequestNode.secretFields).toEqual(["headers.*"]);
		expect(node.secretFields).toEqual(["headers.*"]);
	});

	describe("sending", () => {
		it("sends the secret in the header, with the text around the reference", async () => {
			const credentials = vault();

			const { output, logs } = await send({ url: server.url("/charges"), headers: { Authorization: "Bearer {{ credentials.stripe_live }}" } }, credentials);

			expect(server.requests[0].headers.authorization).toBe(`Bearer ${SECRET}`);
			expect(credentials.asked).toEqual([{ name: "stripe_live", url: server.url("/charges") }]);
			// What the node writes down about the request has no header in it.
			expect(JSON.stringify([output, logs])).not.toContain(SECRET);
		});

		it("sends a header that is the reference alone, and one with two references", async () => {
			const credentials = vault();

			await send({ url: server.url(), headers: { "X-Api-Key": "{{ credentials.stripe_live }}", "X-Pair": "{{ credentials.stripe_live }}:{{ credentials.webhook }};v=1" } }, credentials);

			expect(server.requests[0].headers["x-api-key"]).toBe(SECRET);
			expect(server.requests[0].headers["x-pair"]).toBe(`${SECRET}:${OTHER_SECRET};v=1`);
			expect(credentials.asked.map((question) => question.name)).toEqual(["stripe_live", "stripe_live", "webhook"]);
		});

		it("renders the other expressions of the header beside the reference", async () => {
			const credentials = vault();

			await send({ url: server.url(), headers: { Authorization: "{{ input.scheme }} {{ credentials.stripe_live }} ({{ input.n }})" } }, credentials, { scheme: "Token", n: 3 });

			expect(server.requests[0].headers.authorization).toBe(`Token ${SECRET} (3)`);
		});

		it("asks about the URL it calls, the query of the config included", async () => {
			const credentials = vault();

			await send({ url: server.url("/orders?state=open"), query: { limit: 3 }, headers: { Authorization: "{{ credentials.stripe_live }}" } }, credentials);

			expect(credentials.asked).toEqual([{ name: "stripe_live", url: server.url("/orders?state=open&limit=3") }]);
		});

		it("asks for nothing when no header names a credential", async () => {
			const credentials = vault();

			await send({ method: "POST", url: server.url(), headers: { Authorization: "Bearer written-out" }, body: { a: 1 } }, credentials);

			expect(credentials.asked).toEqual([]);
			expect(server.requests[0].headers.authorization).toBe("Bearer written-out");
		});

		it("sends text of the data that reads like a reference as the text it is", async () => {
			const credentials = vault();

			await send({ url: server.url(), headers: { "X-Echo": "{{ input.text }}" } }, credentials, { text: "{{ credentials.stripe_live }}" });

			expect(server.requests[0].headers["x-echo"]).toBe("{{ credentials.stripe_live }}");
			expect(credentials.asked).toEqual([]);
		});

		it("keeps the key of the step and the headers it adds itself beside a credential", async () => {
			const credentials = vault();

			await send({ method: "POST", url: server.url(), headers: { Authorization: "Bearer {{ credentials.stripe_live }}" }, body: { a: 1 } }, credentials);

			expect(server.requests[0].headers).toMatchObject({ authorization: `Bearer ${SECRET}`, "idempotency-key": "run-1:node-1", "content-type": "application/json", "user-agent": "TinyFlow" });
		});
	});

	describe("refusals", () => {
		it("fails the step with what the resolver answers, and sends nothing", async () => {
			const credentials = vault({}, []);

			const error = await failure({ url: server.url(), headers: { Authorization: "Bearer {{ credentials.missing }}" } }, credentials);

			expect(error).toMatchObject({ code: "CREDENTIAL_NOT_FOUND", category: "configuration" });
			expect(error.message).toContain("credentials.missing");
			expect(server.requests).toHaveLength(0);
		});

		it("sends nothing to a host the credential is not for", async () => {
			const credentials = vault(undefined, [server.host]);

			const error = await failure({ url: server.url(), headers: { Authorization: "Bearer {{ credentials.stripe_live }}" } }, credentials);

			expect(error).toMatchObject({ code: "CREDENTIAL_HOST_NOT_ALLOWED", category: "refused" });
			expect(error.message).not.toContain(SECRET);
			expect(server.requests).toHaveLength(0);
		});

		it("does not ask for the secret of a request it does not send", async () => {
			const credentials = vault();

			const error = await failure({ url: "{{ input.url }}", headers: { Authorization: "Bearer {{ credentials.stripe_live }}" } }, credentials, { url: "http://10.0.0.5/" });

			expect(error).toMatchObject({ code: "HTTP_ADDRESS_REFUSED" });
			expect(credentials.asked).toEqual([]);
		});

		it.each([
			["the URL", { url: "http://127.0.0.1/{{ credentials.stripe_live }}" }],
			["a query parameter", { url: "http://127.0.0.1/", query: { key: "{{ credentials.stripe_live }}" } }],
			["the body", { method: "POST", url: "http://127.0.0.1/", body: { deep: [{ key: "{{ credentials.stripe_live }}" }] } }],
		])("refuses a credential in %s when a run reaches it all the same", async (_what, config) => {
			const credentials = vault();
			const withPort = { ...config, url: config.url.replace("127.0.0.1", server.host) };

			const error = await failure(withPort, credentials);

			expect(error).toMatchObject({ code: "EXPR_CREDENTIAL_NOT_ALLOWED" });
			expect(credentials.asked).toEqual([]);
			expect(server.requests).toHaveLength(0);
		});

		it.each([
			["a line break", "abc\r\nX-Injected: 1"],
			["a NUL character", "abc\u0000def"],
			["a character a header cannot carry", "abc☃def"],
		])("refuses a secret with %s, without repeating it", async (_what, secret) => {
			const credentials = vault({ stripe_live: secret });

			const error = await failure({ url: server.url(), headers: { Authorization: "Bearer {{ credentials.stripe_live }}" } }, credentials);

			expect(error.message).toContain('"Authorization"');
			expect(error.message).not.toContain("abc");
			expect(server.requests).toHaveLength(0);
		});

		it("refuses a line break in the text beside a reference before it asks for the secret", async () => {
			const credentials = vault();

			const error = await failure({ url: server.url(), headers: { Authorization: "{{ input.scheme }} {{ credentials.stripe_live }}" } }, credentials, { scheme: "a\r\nX-Injected: 1" });

			expect(error.message).toMatch(/line break/);
			expect(credentials.asked).toEqual([]);
			expect(server.requests).toHaveLength(0);
		});
	});

	describe("redirects (decision C8)", () => {
		const headers = { Authorization: "Bearer {{ credentials.stripe_live }}", Cookie: "session=written-out", "X-Api-Version": "2" };

		it("asks again for every request of a chain, about the URL of that request", async () => {
			redirectTo(() => "/there");
			const credentials = vault();

			await send({ url: server.url("/start"), headers }, credentials);

			expect(credentials.asked).toEqual([
				{ name: "stripe_live", url: server.url("/start") },
				{ name: "stripe_live", url: server.url("/there") },
			]);
			expect(server.requests.map((request) => request.headers.authorization)).toEqual([`Bearer ${SECRET}`, `Bearer ${SECRET}`]);
		});

		it("keeps the credential across a redirect to another host that the resolver accepts", async () => {
			redirectTo(() => `http://other.test:${server.port}/there`);
			const credentials = vault();

			await send({ url: `http://api.test:${server.port}/start`, headers }, credentials);

			const [first, second] = server.requests;
			expect(first.headers).toMatchObject({ authorization: `Bearer ${SECRET}`, cookie: "session=written-out" });
			expect(second.headers.host).toBe(`other.test:${server.port}`);
			expect(second.headers.authorization).toBe(`Bearer ${SECRET}`);
			// A header that was written out still stays with the server it was written for.
			expect(second.headers.cookie).toBeUndefined();
			expect(second.headers["x-api-version"]).toBe("2");
			expect(credentials.asked[1]).toEqual({ name: "stripe_live", url: `http://other.test:${server.port}/there` });
		});

		it("fails the step on a redirect to a host the credential is not for, and does not call it", async () => {
			redirectTo(() => `http://other.test:${server.port}/there`);
			const credentials = vault(undefined, [`other.test:${server.port}`]);

			const error = await failure({ url: `http://api.test:${server.port}/start`, headers }, credentials);

			expect(error).toMatchObject({ code: "CREDENTIAL_HOST_NOT_ALLOWED", category: "refused" });
			expect(error.message).toContain("credentials.stripe_live");
			expect(error.message).not.toContain(SECRET);
			expect(server.requests).toHaveLength(1);
		});

		it("keeps the credential when a redirect turns a POST into a GET", async () => {
			redirectTo(() => "/there", 303);
			const credentials = vault();

			await send({ method: "POST", url: server.url("/start"), headers, body: { a: 1 } }, credentials);

			expect(server.requests.map((request) => request.method)).toEqual(["POST", "GET"]);
			expect(server.requests[1].headers.authorization).toBe(`Bearer ${SECRET}`);
			expect(server.requests[1].headers["content-type"]).toBeUndefined();
		});

		it("answers the redirect itself, with one question, when the config says not to follow", async () => {
			redirectTo(() => `http://other.test:${server.port}/there`);
			const credentials = vault();

			const { output } = await send({ url: server.url("/start"), headers, followRedirects: false }, credentials);

			expect(output).toMatchObject({ status: 302 });
			expect(credentials.asked).toHaveLength(1);
		});
	});

	describe("what the config already tells (decision C4)", () => {
		const stripe: KnownCredential = { name: "stripe_live", allowedHosts: ["api.stripe.com", "files.stripe.com:8443"] };
		const problems = (url: string, credentials: KnownCredential[] = [stripe]): string[] =>
			httpRequestNode.credentialProblems?.(httpRequestNode.configSchema.parse({ url, headers: { Authorization: "Bearer {{ credentials.stripe_live }}" } }), credentials) ?? ["the node has no check"];

		it.each(["https://api.stripe.com/v1/charges", "https://api.stripe.com:443/", "https://API.Stripe.com/v1", "https://files.stripe.com:8443/upload", "https://api.stripe.com/v1/charges/{{ input.id }}?expand={{ input.expand }}"])(
			"finds nothing wrong with %s",
			(url) => {
				expect(problems(url)).toEqual([]);
			},
		);

		it.each([
			["another host", "https://api.example.com/v1", "api.example.com"],
			["another port", "https://api.stripe.com:8443/v1", "api.stripe.com:8443"],
			["a host below it", "https://eu.api.stripe.com/v1", "eu.api.stripe.com"],
			["another host before a template", "https://api.example.com/orders/{{ input.id }}", "api.example.com"],
		])("reports %s, with the credential, the host, and the hosts it is for", (_what, url, host) => {
			const [problem, ...more] = problems(url);

			expect(more).toEqual([]);
			expect(problem).toContain("credentials.stripe_live");
			expect(problem).toContain(host);
			expect(problem).toContain("api.stripe.com, files.stripe.com:8443");
		});

		it("reports a URL that is not https, and says so", () => {
			const [problem, ...more] = problems("http://api.stripe.com/v1");

			expect(more).toEqual([]);
			expect(problem).toContain("credentials.stripe_live");
			expect(problem).toMatch(/https/);
		});

		it.each(["https://{{ input.host }}/v1", "{{ input.url }}", "https://api.{{ input.region }}.stripe.com/v1", "{{ input.scheme }}://api.example.com/"])("cannot tell for %s, whose host a run decides", (url) => {
			expect(problems(url)).toEqual([]);
		});

		it("reports each credential that the URL is not for", () => {
			const other: KnownCredential = { name: "webhook", allowedHosts: ["hooks.example.com"] };
			const both: KnownCredential = { name: "both", allowedHosts: ["hooks.example.com", "api.stripe.com"] };

			const found = problems("https://hooks.example.com/in", [stripe, other, both]);

			expect(found).toHaveLength(1);
			expect(found[0]).toContain("credentials.stripe_live");
		});
	});
});

describe("credentials in a workflow of built-in nodes (decision F28)", () => {
	const registry = registerBuiltinNodes(new NodeRegistry());

	const id = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
	const position = { x: 0, y: 0 };
	const REFERENCE = "{{ credentials.stripe_live }}";

	/** trigger → set → ifElse → (true) delay → httpRequest → log → end, (false) end. */
	const workflow = (configs: Partial<Record<"set" | "ifElse" | "delay" | "httpRequest" | "log" | "end", Record<string, unknown>>> = {}): WorkflowDefinition => ({
		schemaVersion: 1,
		id: id(100),
		version: 1,
		nodes: [
			{ id: id(1), kind: "manualTrigger", config: {}, position },
			{ id: id(2), kind: "set", config: configs.set ?? { fields: [] }, position },
			{ id: id(3), kind: "ifElse", config: configs.ifElse ?? { condition: true }, position },
			{ id: id(4), kind: "delay", config: configs.delay ?? { duration: { amount: 1, unit: "seconds" } }, position },
			{ id: id(5), kind: "httpRequest", config: configs.httpRequest ?? { url: "https://api.stripe.com/v1/charges", headers: { Authorization: `Bearer ${REFERENCE}` } }, position },
			{ id: id(6), kind: "log", config: configs.log ?? { message: "called" }, position },
			{ id: id(7), kind: "end", config: configs.end ?? {}, position },
			{ id: id(8), kind: "end", config: {}, position },
		],
		edges: [
			{ id: id(11), from: { nodeId: id(1), port: "default" }, to: { nodeId: id(2), port: "default" } },
			{ id: id(12), from: { nodeId: id(2), port: "default" }, to: { nodeId: id(3), port: "default" } },
			{ id: id(13), from: { nodeId: id(3), port: "true" }, to: { nodeId: id(4), port: "default" } },
			{ id: id(14), from: { nodeId: id(4), port: "default" }, to: { nodeId: id(5), port: "default" } },
			{ id: id(15), from: { nodeId: id(5), port: "default" }, to: { nodeId: id(6), port: "default" } },
			{ id: id(16), from: { nodeId: id(6), port: "default" }, to: { nodeId: id(7), port: "default" } },
			{ id: id(17), from: { nodeId: id(3), port: "false" }, to: { nodeId: id(8), port: "default" } },
		],
	});

	const stripe: KnownCredential = { name: "stripe_live", allowedHosts: ["api.stripe.com"] };
	const codes = (definition: WorkflowDefinition, credentials?: KnownCredential[]) =>
		validateWorkflow(definition, registry, credentials ? { credentials } : undefined).errors.map((error) => `${error.code}:${error.nodeId}`);

	it("passes validation with a credential in a header of an HTTP request", () => {
		expect(validateWorkflow(workflow(), registry)).toEqual({ valid: true, errors: [] });
		expect(validateWorkflow(workflow(), registry, { credentials: [stripe] })).toEqual({ valid: true, errors: [] });
	});

	it.each([
		["the URL of an HTTP request", { httpRequest: { url: `https://api.stripe.com/${REFERENCE}` } }, 5],
		["a query parameter of an HTTP request", { httpRequest: { url: "https://api.stripe.com", query: { key: REFERENCE } } }, 5],
		["the body of an HTTP request", { httpRequest: { method: "POST", url: "https://api.stripe.com", body: { key: REFERENCE } } }, 5],
		["a Set node", { set: { fields: [{ name: "key", value: REFERENCE }] } }, 2],
		["the condition of an If/Else node", { ifElse: { condition: REFERENCE } }, 3],
		["the time of a Delay node", { delay: { until: REFERENCE } }, 4],
		["the message of a Log node", { log: { message: `key ${REFERENCE}` } }, 6],
		["the output of an End node", { end: { output: { key: REFERENCE } } }, 7],
	] as const)("fails validation with a credential in %s", (_what, configs, node) => {
		const definition = workflow({ httpRequest: { url: "https://api.stripe.com" }, ...configs });

		expect(codes(definition, [stripe])).toEqual([`CREDENTIAL_NOT_ALLOWED:${id(node)}`]);
	});

	it.each([
		["a name in brackets", 'Bearer {{ credentials["stripe_live"] }}'],
		["a name read from the data", "Bearer {{ credentials[input.name] }}"],
		["a property of the credential", "Bearer {{ credentials.stripe_live.apiKey }}"],
		["a credential with a default", 'Bearer {{ credentials.stripe_live ?? "none" }}'],
		["a credential that is compared", '{{ credentials.stripe_live == "sk_live_1" }}'],
	])("fails validation with %s: the name is written out, and the reference stands alone", (_what, value) => {
		const definition = workflow({ httpRequest: { url: "https://api.stripe.com", headers: { Authorization: value } } });

		expect(codes(definition, [stripe])).toEqual([`INVALID_NODE_CONFIG:${id(5)}`]);
	});

	it("fails validation with a credential the owner does not have", () => {
		expect(codes(workflow(), [])).toEqual([`CREDENTIAL_NOT_FOUND:${id(5)}`]);
		expect(codes(workflow(), [{ name: "stripe_test", allowedHosts: ["api.stripe.com"] }])).toEqual([`CREDENTIAL_NOT_FOUND:${id(5)}`]);
	});

	it("fails validation with a URL written out that the credential is not for", () => {
		const elsewhere = workflow({ httpRequest: { url: "https://api.example.com/v1", headers: { Authorization: `Bearer ${REFERENCE}` } } });
		const result = validateWorkflow(elsewhere, registry, { credentials: [stripe] });

		expect(result.errors).toEqual([expect.objectContaining({ code: "CREDENTIAL_HOST_NOT_ALLOWED", nodeId: id(5) })]);
		expect(result.errors[0].message).toContain("credentials.stripe_live");
		expect(result.errors[0].message).toContain("api.example.com");
		// Without the owner's credentials there is no host to hold the URL against.
		expect(codes(elsewhere)).toEqual([]);
	});

	it("passes validation with a URL whose host a run decides", () => {
		const computed = workflow({ httpRequest: { url: "https://{{ trigger.host }}/v1", headers: { Authorization: `Bearer ${REFERENCE}` } } });

		expect(codes(computed, [stripe])).toEqual([]);
	});
});
