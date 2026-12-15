import { gzipSync } from "node:zlib";
import { afterAll, beforeAll, beforeEach, describe, it, expect } from "vitest";
import { TinyFlowError, type NodeDefinition, type NodeLogRecord } from "@tinyflow/schemas";
import { HttpRequestError, createHttpRequestNode, httpRequestNode, type HttpRequestConfig } from "../httpRequest.js";
import type { ResolvedAddress } from "../httpClient.js";
import { closedPort, json, send, startTestServer, type TestServer } from "./http-test-server.js";
import { runError, runOk, type RunOptions } from "./test-helpers.js";

// What a name resolves to in these tests. Nothing here asks a name server.
const NAMES: Record<string, ResolvedAddress[]> = {
	// The test server, by two names. Both are exceptions, with its port.
	"api.test": [{ address: "127.0.0.1", family: 4 }],
	"other.test": [{ address: "127.0.0.1", family: 4 }],
	// The test server again, by a name that is no exception.
	"loopback.test": [{ address: "127.0.0.1", family: 4 }],
	"private.test": [{ address: "10.0.0.5", family: 4 }],
	"home.test": [{ address: "192.168.1.10", family: 4 }],
	"metadata.test": [{ address: "169.254.169.254", family: 4 }],
	"loopback6.test": [{ address: "::1", family: 6 }],
	"local6.test": [{ address: "fd12:3456:789a::1", family: 6 }],
	"linklocal6.test": [{ address: "fe80::1", family: 6 }],
	"mapped.test": [{ address: "::ffff:10.0.0.5", family: 6 }],
	"mixed.test": [
		{ address: "93.184.216.34", family: 4 },
		{ address: "10.0.0.5", family: 4 },
	],
};

interface Failure {
	code?: string;
	category?: string;
	message: string;
	retryAfterMs?: number;
}

let server: TestServer;
let node: NodeDefinition<HttpRequestConfig>;
const resolved: string[] = [];

beforeAll(async () => {
	server = await startTestServer();
	node = createHttpRequestNode({
		allowedPrivateHosts: [server.host, `api.test:${server.port}`, `other.test:${server.port}`],
		resolve: async (hostname) => {
			resolved.push(hostname);
			const addresses = NAMES[hostname];
			if (addresses === undefined) {
				throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${hostname}`), { code: "ENOTFOUND" });
			}
			return addresses;
		},
	});
});

afterAll(async () => {
	await server.close();
});

beforeEach(() => {
	server.reset();
	resolved.length = 0;
});

async function failure(config: unknown, input: unknown = {}, options: RunOptions = {}): Promise<Failure> {
	return (await runError(node, config, input, options)) as Failure;
}

// The paths of the issues a config has, as `a.b`.
function issuePaths(config: unknown, definition: NodeDefinition<HttpRequestConfig> = httpRequestNode): string[] {
	const parsed = definition.configSchema.safeParse(config);
	return parsed.success ? [] : parsed.error.issues.map((issue) => issue.path.join("."));
}

describe("httpRequest node", () => {
	it("is an action with one input port and one output port", () => {
		expect(httpRequestNode.kind).toBe("httpRequest");
		expect(httpRequestNode.category).toBe("action");
		expect(httpRequestNode.ports).toEqual({ inputs: ["default"], outputs: ["default"] });
	});

	it("is tried three times by default, on the failures that trying again can fix (decision F17)", () => {
		expect(httpRequestNode.defaultRetry).toEqual({
			maxAttempts: 3,
			initialDelayMs: 1000,
			multiplier: 2,
			maxDelayMs: 60_000,
			jitter: "full",
			retryOn: ["timeout", "network", "rate_limited", "server_error"],
		});
	});

	describe("config (decisions F24, F52, F53)", () => {
		it("needs a URL only, and fills in the rest", () => {
			expect(httpRequestNode.configSchema.parse({ url: "https://api.example.com/orders" })).toEqual({
				method: "GET",
				url: "https://api.example.com/orders",
				timeoutMs: 30_000,
				followRedirects: true,
				failOnErrorStatus: true,
				idempotencyKey: { enabled: true, header: "Idempotency-Key" },
			});
		});

		it("accepts every part", () => {
			const config = {
				method: "POST",
				url: "https://api.example.com/orders/{{ input.id }}",
				query: { expand: "items", page: 2, dryRun: false, filter: "{{ input.filter }}" },
				headers: { Accept: "application/json", "X-Request-Source": "tinyflow {{ input.id }}" },
				body: { id: "{{ input.id }}", items: [1, 2, { sku: "{{ input.sku }}" }], note: null },
				timeoutMs: 120_000,
				followRedirects: false,
				failOnErrorStatus: false,
				idempotencyKey: { enabled: false, header: "X-Request-Id" },
			};

			expect(httpRequestNode.configSchema.parse(config)).toEqual(config);
		});

		it.each(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"])("accepts the method %s", (method) => {
			expect(issuePaths({ method, url: "https://example.com" })).toEqual([]);
		});

		it.each(["get", "OPTIONS", "TRACE", "CONNECT", "", 5])("rejects the method %j", (method) => {
			expect(issuePaths({ method, url: "https://example.com" })).toEqual(["method"]);
		});

		it("rejects a config without a URL, and a URL that is not text", () => {
			expect(issuePaths({})).toEqual(["url"]);
			expect(issuePaths({ url: 5 })).toEqual(["url"]);
			expect(issuePaths({ url: "" })).toEqual(["url"]);
		});

		it("holds the timeout to whole milliseconds between 100 and 120,000", () => {
			for (const timeoutMs of [100, 30_000, 120_000]) {
				expect(issuePaths({ url: "https://example.com", timeoutMs })).toEqual([]);
			}
			for (const timeoutMs of [0, 99, 120_001, 1500.5, -1, "30000"]) {
				expect(issuePaths({ url: "https://example.com", timeoutMs })).toEqual(["timeoutMs"]);
			}
		});

		it("reports a template that does not parse where it is", () => {
			const url = "https://example.com";

			expect(issuePaths({ url: "https://example.com/{{ input. }}" })).toEqual(["url"]);
			expect(issuePaths({ url, query: { q: "{{ nope }}" } })).toEqual(["query.q"]);
			expect(issuePaths({ url, headers: { "X-A": "{{ }}" } })).toEqual(["headers.X-A"]);
			expect(issuePaths({ method: "POST", url, body: { deep: ["{{ input.a ++ }}"] } })).toEqual(["body"]);
		});

		it("rejects a body on GET and on HEAD", () => {
			expect(issuePaths({ method: "GET", url: "https://example.com", body: { a: 1 } })).toEqual(["body"]);
			expect(issuePaths({ method: "HEAD", url: "https://example.com", body: "text" })).toEqual(["body"]);
			expect(issuePaths({ url: "https://example.com", body: null })).toEqual(["body"]);
			expect(issuePaths({ method: "DELETE", url: "https://example.com", body: { a: 1 } })).toEqual([]);
		});

		it("rejects a body that is not JSON", () => {
			expect(issuePaths({ method: "POST", url: "https://example.com", body: { at: new Date(0) } })).toEqual(["body"]);
			expect(issuePaths({ method: "POST", url: "https://example.com", body: { n: Number.NaN } })).toEqual(["body"]);
		});

		it.each(["host", "Host", "content-length", "Content-Length", "transfer-encoding", "connection", "Connection", "keep-alive", "upgrade", "expect", "te", "trailer"])(
			"rejects the header %s, which the client sets itself",
			(name) => {
				expect(issuePaths({ url: "https://example.com", headers: { [name]: "value" } })).toEqual([`headers.${name}`]);
			},
		);

		it.each(["", "x y", "x:y", "x\ny", "héader", "(x)"])("rejects the header name %j", (name) => {
			expect(issuePaths({ url: "https://example.com", headers: { [name]: "value" } })).toEqual([`headers.${name}`]);
		});

		it("rejects a header that is stated twice in different case", () => {
			expect(issuePaths({ url: "https://example.com", headers: { Accept: "a", accept: "b" } })).toEqual(["headers.accept"]);
		});

		it("rejects a header value that is not text", () => {
			expect(issuePaths({ url: "https://example.com", headers: { "X-A": 5 } })).toEqual(["headers.X-A"]);
		});

		it("takes text, numbers, and booleans as query values, and nothing else", () => {
			expect(issuePaths({ url: "https://example.com", query: { a: "x", b: 1, c: true } })).toEqual([]);
			expect(issuePaths({ url: "https://example.com", query: { a: { b: 1 } } })).toEqual(["query.a"]);
			expect(issuePaths({ url: "https://example.com", query: { a: null } })).toEqual(["query.a"]);
			expect(issuePaths({ url: "https://example.com", query: { a: ["x"] } })).toEqual(["query.a"]);
		});

		it("takes at most 100 headers and 100 query parameters", () => {
			const many = (count: number) => Object.fromEntries(Array.from({ length: count }, (_, i) => [`k${i}`, "v"]));

			expect(issuePaths({ url: "https://example.com", headers: many(100), query: many(100) })).toEqual([]);
			expect(issuePaths({ url: "https://example.com", headers: many(101) })).toEqual(["headers"]);
			expect(issuePaths({ url: "https://example.com", query: many(101) })).toEqual(["query"]);
		});

		it("holds the header of the idempotency key to the rules of a header", () => {
			const url = "https://example.com";

			expect(issuePaths({ url, idempotencyKey: {} })).toEqual([]);
			expect(issuePaths({ url, idempotencyKey: { header: "X-Request-Id" } })).toEqual([]);
			expect(issuePaths({ url, idempotencyKey: { header: "x y" } })).toEqual(["idempotencyKey.header"]);
			expect(issuePaths({ url, idempotencyKey: { header: "Host" } })).toEqual(["idempotencyKey.header"]);
			expect(issuePaths({ url, idempotencyKey: { enabled: "yes" } })).toEqual(["idempotencyKey.enabled"]);
			expect(issuePaths({ url, idempotencyKey: { key: "mine" } })).toEqual(["idempotencyKey"]);
		});

		it("lists what its templates read, for the check of references", () => {
			const config = httpRequestNode.configSchema.parse({
				method: "POST",
				url: "https://example.com/{{ trigger.path }}",
				query: { q: "{{ input.term }}", page: 1 },
				headers: { "X-Tenant": "{{ nodes.lookup.output.tenant }}" },
				body: { ids: ["{{ nodes.orders.output.ids }}"] },
			});

			expect(httpRequestNode.references?.(config).map((reference) => `${reference.root}.${reference.segments.join(".")}`)).toEqual([
				"trigger.path",
				"input.term",
				"nodes.lookup.output.tenant",
				"nodes.orders.output.ids",
			]);
		});

		describe("a URL that is written out (decisions F25, F48, F52)", () => {
			it.each(["https://api.example.com/v1/orders?state=open", "http://example.com:8080/", "https://8.8.8.8/dns-query", "https://[2606:4700:4700::1111]/"])("accepts %s", (url) => {
				expect(issuePaths({ url })).toEqual([]);
			});

			it.each([
				"not a url",
				"example.com/orders",
				"/orders",
				"ftp://example.com/file",
				"file:///etc/passwd",
				"https://ada:s3cr3t@example.com/",
				"http://127.0.0.1/",
				"http://127.0.0.1:8080/admin",
				"http://localhost:3000/",
				"http://10.0.0.5/",
				"http://172.16.0.1/",
				"http://192.168.1.1/",
				"http://169.254.169.254/latest/meta-data/",
				"http://100.64.0.1/",
				"http://0.0.0.0/",
				"http://[::1]/",
				"http://[fe80::1]/",
				"http://[fd00::1]/",
				"http://[::ffff:10.0.0.1]/",
				"http://2130706433/",
				"http://0x7f.1/",
			])("rejects %s", (url) => {
				expect(issuePaths({ url })).toEqual(["url"]);
			});

			it("says why, and names the address", () => {
				const parsed = httpRequestNode.configSchema.safeParse({ url: "http://169.254.169.254/latest/meta-data/" });

				expect(parsed.success).toBe(false);
				expect(parsed.error?.issues[0].message).toContain("169.254.169.254");
				expect(parsed.error?.issues[0].message).toContain("link-local");
			});

			it("does not repeat the password of a URL that carries one", () => {
				const parsed = httpRequestNode.configSchema.safeParse({ url: "https://ada:s3cr3t@example.com/" });

				expect(parsed.error?.issues[0].message).not.toContain("s3cr3t");
			});

			it("checks the host when the templates come after it", () => {
				expect(issuePaths({ url: "http://10.0.0.5/orders/{{ input.id }}" })).toEqual(["url"]);
				expect(issuePaths({ url: "http://localhost:3000?id={{ input.id }}" })).toEqual(["url"]);
				expect(issuePaths({ url: "ftp://example.com/{{ input.file }}" })).toEqual(["url"]);
				expect(issuePaths({ url: "https://api.example.com/orders/{{ input.id }}" })).toEqual([]);
			});

			it("leaves a URL to the run when a template takes part in its host", () => {
				expect(issuePaths({ url: "{{ input.url }}" })).toEqual([]);
				expect(issuePaths({ url: "https://{{ input.host }}/orders" })).toEqual([]);
				expect(issuePaths({ url: "http://10.0.0.{{ input.last }}/orders" })).toEqual([]);
				expect(issuePaths({ url: "{{ input.base }}/orders" })).toEqual([]);
			});

			it("accepts a host and port that the installation has stated as an exception (decision F7)", () => {
				const withExceptions = createHttpRequestNode({ allowedPrivateHosts: ["10.0.0.5:443", "localhost:8080"] });

				expect(issuePaths({ url: "https://10.0.0.5/orders" }, withExceptions)).toEqual([]);
				expect(issuePaths({ url: "http://localhost:8080/orders/{{ input.id }}" }, withExceptions)).toEqual([]);
				expect(issuePaths({ url: "http://10.0.0.5/orders" }, withExceptions)).toEqual(["url"]);
				expect(issuePaths({ url: "http://localhost:8081/" }, withExceptions)).toEqual(["url"]);
				expect(issuePaths({ url: "https://10.0.0.6/" }, withExceptions)).toEqual(["url"]);
			});
		});
	});

	describe("the request", () => {
		it.each(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"])("sends a %s request", async (method) => {
			await runOk(node, { method, url: server.url("/orders") }, {});

			expect(server.requests).toHaveLength(1);
			expect(server.requests[0].method).toBe(method);
			expect(server.requests[0].url).toBe("/orders");
		});

		it("renders the templates of the URL and inserts them as they are", async () => {
			await runOk(node, { url: "{{ input.base }}/orders/{{ input.id }}?state={{ trigger.state }}" }, { base: server.url("/v1").replace(/\/$/, ""), id: 7 }, { trigger: { state: "open" } });

			expect(server.requests[0].url).toBe("/v1/orders/7?state=open");
		});

		it("adds the query parameters to the URL, encoded", async () => {
			await runOk(
				node,
				{ url: server.url("/search?source=flow"), query: { q: "{{ input.term }}", page: 2, exact: true, "sort by": "a&b=c", id: "{{ input.id }}" } },
				{ term: "café au lait", id: 7 },
			);

			const received = new URL(server.requests[0].url, "http://server");
			expect([...received.searchParams]).toEqual([
				["source", "flow"],
				["q", "café au lait"],
				["page", "2"],
				["exact", "true"],
				["sort by", "a&b=c"],
				["id", "7"],
			]);
			expect(server.requests[0].url).toContain("a%26b%3Dc");
			expect(server.requests[0].url).toContain("caf%C3%A9");
		});

		it("fails the step when a query parameter renders to a list, an object, or null", async () => {
			for (const value of [["a"], { a: 1 }, null]) {
				const error = await failure({ url: server.url(), query: { q: "{{ input.value }}" } }, { value });

				expect(error).toMatchObject({ code: "NODE_INPUT_INVALID", category: "validation" });
				expect(error.message).toContain('"q"');
			}
			expect(server.requests).toHaveLength(0);
		});

		it("sends the headers, rendered", async () => {
			await runOk(node, { url: server.url(), headers: { Accept: "application/json", "X-Tenant": "tenant-{{ input.tenant }}", "X-Count": "{{ input.count }}" } }, { tenant: "acme", count: 3 });

			expect(server.requests[0].headers).toMatchObject({ accept: "application/json", "x-tenant": "tenant-acme", "x-count": "3" });
		});

		it("names itself as the user agent unless the config names another", async () => {
			await runOk(node, { url: server.url() }, {});
			await runOk(node, { url: server.url(), headers: { "User-Agent": "orders-bot/2" } }, {});

			expect(server.requests[0].headers["user-agent"]).toBe("TinyFlow");
			expect(server.requests[1].headers["user-agent"]).toBe("orders-bot/2");
		});

		it("fails the step when a header value has a line break, and sends nothing (decision F52)", async () => {
			for (const value of ["a\r\nX-Injected: yes", "a\nb", "a\rb", "a\u0000b"]) {
				const error = await failure({ url: server.url(), headers: { "X-A": "{{ input.value }}" } }, { value });

				expect(error).toMatchObject({ code: "NODE_INPUT_INVALID", category: "validation" });
				expect(error.message).toContain("X-A");
				expect(error.message).not.toContain("Injected");
			}
			expect(server.requests).toHaveLength(0);
		});

		it("fails the step when a header value has a character that a header cannot carry", async () => {
			const error = await failure({ url: server.url(), headers: { "X-A": "{{ input.value }}" } }, { value: "price 5 €" });

			expect(error).toMatchObject({ code: "NODE_INPUT_INVALID", category: "validation" });
			expect(server.requests).toHaveLength(0);
		});

		it("fails the step when a header renders to a list or an object", async () => {
			const error = await failure({ url: server.url(), headers: { "X-A": "{{ input.value }}" } }, { value: { a: 1 } });

			expect(error).toMatchObject({ code: "NODE_INPUT_INVALID", category: "validation" });
		});

		it("sends the body as JSON, with its templates rendered and their types kept", async () => {
			await runOk(
				node,
				{ method: "POST", url: server.url("/orders"), body: { id: "{{ input.id }}", note: "order {{ input.id }}", nested: { tags: "{{ input.tags }}", fixed: [1, true, null] } } },
				{ id: 7, tags: ["a", "b"] },
			);

			expect(server.requests[0].headers["content-type"]).toBe("application/json");
			expect(JSON.parse(server.requests[0].body)).toEqual({ id: 7, note: "order 7", nested: { tags: ["a", "b"], fixed: [1, true, null] } });
		});

		it("sends a body that is text, a number, or null as JSON too", async () => {
			await runOk(node, { method: "POST", url: server.url(), body: "plain {{ input.id }}" }, { id: 7 });
			await runOk(node, { method: "PUT", url: server.url(), body: null }, {});

			expect(server.requests[0].body).toBe('"plain 7"');
			expect(server.requests[1].body).toBe("null");
		});

		it("keeps the content type the config names for the body", async () => {
			await runOk(node, { method: "POST", url: server.url(), headers: { "Content-Type": "application/vnd.api+json" }, body: { data: [] } }, {});

			expect(server.requests[0].headers["content-type"]).toBe("application/vnd.api+json");
		});

		it("sends no body and no content type when the config has no body", async () => {
			await runOk(node, { method: "POST", url: server.url() }, {});

			expect(server.requests[0].body).toBe("");
			expect(server.requests[0].headers["content-type"]).toBeUndefined();
		});

		it("fails the step when a body is larger than 1 MB, and sends nothing", async () => {
			// The input is within what a step may hand on; the body repeats it six times.
			const body = Object.fromEntries(["a", "b", "c", "d", "e", "f"].map((key) => [key, "{{ input.chunk }}"]));

			const error = await failure({ method: "POST", url: server.url(), body }, { chunk: "x".repeat(200_000) });

			expect(error).toMatchObject({ code: "NODE_INPUT_INVALID", category: "validation" });
			expect(server.requests).toHaveLength(0);
		});

		it("fails the step when the URL does not render to text", async () => {
			const error = await failure({ url: "{{ input.url }}" }, { url: { href: "x" } });

			expect(error).toMatchObject({ code: "EXPR_TYPE_MISMATCH" });
		});

		it("fails the step when the URL reads something that is not there", async () => {
			const error = await failure({ url: "{{ input.missing }}" }, {});

			expect(error).toMatchObject({ code: "EXPR_MISSING_REFERENCE" });
		});

		it("fails the step when the rendered URL is not one, without repeating it", async () => {
			for (const url of ["orders?api_key=hunter2", "http://exa mple.com/?api_key=hunter2", ""]) {
				const error = await failure({ url: "{{ input.url }}" }, { url });

				expect(error).toMatchObject({ code: "NODE_INPUT_INVALID", category: "validation" });
				expect(error.message).not.toContain("hunter2");
			}
		});

		it("fails the step when the rendered URL carries a user name or a password, without repeating them (decision F52)", async () => {
			const error = await failure({ url: "{{ input.url }}" }, { url: `http://ada:s3cr3t@${server.host}/` });

			expect(error).toMatchObject({ code: "NODE_INPUT_INVALID", category: "validation" });
			expect(error.message).not.toContain("s3cr3t");
			expect(error.message).not.toContain("ada");
			expect(server.requests).toHaveLength(0);
		});

		it("refuses a rendered URL that is not http or https", async () => {
			for (const url of ["ftp://example.com/file", "file:///etc/passwd", "gopher://example.com/"]) {
				expect(await failure({ url: "{{ input.url }}" }, { url })).toMatchObject({ code: "HTTP_ADDRESS_REFUSED", category: "refused" });
			}
		});
	});

	describe("the answer (decision F24)", () => {
		it("answers the status, the headers, and the body on the default port", async () => {
			server.handle((_request, response) => json(response, 201, { id: 7, items: ["a"] }, { "x-request-id": "r-1" }));

			const { output, selectedPort } = await runOk(node, { method: "POST", url: server.url("/orders"), body: {} }, {});

			expect(selectedPort).toBe("default");
			expect(output).toMatchObject({ status: 201, headers: { "content-type": "application/json", "x-request-id": "r-1" }, body: { id: 7, items: ["a"] } });
			expect(Object.keys(output as object)).toEqual(["status", "headers", "body"]);
		});

		it.each(["application/json", "application/json; charset=utf-8", "APPLICATION/JSON", "application/problem+json", "application/vnd.api+json;charset=utf-8"])("parses a body of the type %s", async (type) => {
			server.handle((_request, response) => send(response, 200, type, '{"total": 12.5, "name": "café"}'));

			const { output } = await runOk(node, { url: server.url() }, {});

			expect(output).toMatchObject({ body: { total: 12.5, name: "café" } });
		});

		it.each(["text/plain", "text/html; charset=utf-8", "text/csv", "application/xml", "application/atom+xml", "application/x-www-form-urlencoded"])("keeps a body of the type %s as text", async (type) => {
			server.handle((_request, response) => send(response, 200, type, "<p>café & more</p>"));

			const { output } = await runOk(node, { url: server.url() }, {});

			expect(output).toMatchObject({ body: "<p>café & more</p>" });
		});

		it("reads text in the character set its type names", async () => {
			server.handle((_request, response) => send(response, 200, "text/plain; charset=iso-8859-1", Buffer.from([0x63, 0x61, 0x66, 0xe9])));

			expect((await runOk(node, { url: server.url() }, {})).output).toMatchObject({ body: "café" });
		});

		it("answers null for an empty body", async () => {
			server.handle((_request, response) => send(response, 200, "application/json", ""));
			expect((await runOk(node, { url: server.url() }, {})).output).toMatchObject({ status: 200, body: null });

			server.handle((_request, response) => {
				response.writeHead(204);
				response.end();
			});
			expect((await runOk(node, { method: "DELETE", url: server.url() }, {})).output).toMatchObject({ status: 204, body: null });
		});

		it("answers null as the body of a HEAD request, and its headers", async () => {
			server.handle((_request, response) => {
				response.writeHead(200, { "content-type": "application/json", "content-length": "1234", "x-total": "5" });
				response.end();
			});

			expect((await runOk(node, { method: "HEAD", url: server.url() }, {})).output).toMatchObject({ status: 200, headers: { "x-total": "5" }, body: null });
		});

		it("keeps a body without a content type as text when it is text", async () => {
			server.handle((_request, response) => send(response, 200, null, "plain café"));

			expect((await runOk(node, { url: server.url() }, {})).output).toMatchObject({ body: "plain café" });
		});

		it("refuses a body without a content type that is not text", async () => {
			server.handle((_request, response) => send(response, 200, null, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xff, 0xfe, 0x00])));

			expect(await failure({ url: server.url() })).toMatchObject({ code: "HTTP_RESPONSE_UNSUPPORTED", category: "validation" });
		});

		it.each(["image/png", "application/octet-stream", "application/pdf", "application/zip", "multipart/form-data; boundary=x"])("refuses a body of the type %s and names the type", async (type) => {
			server.handle((_request, response) => send(response, 200, type, Buffer.from([0x89, 0x50, 0x4e, 0x47])));

			const error = await failure({ url: server.url() });

			expect(error).toMatchObject({ code: "HTTP_RESPONSE_UNSUPPORTED", category: "validation" });
			expect(error.message).toContain(type.split(";")[0]);
			expect(error.message).toContain(server.host);
		});

		it("refuses JSON that does not parse, without repeating it", async () => {
			server.handle((_request, response) => send(response, 200, "application/json", '{"token": "tok_live_123", '));

			const error = await failure({ url: server.url() });

			expect(error).toMatchObject({ code: "HTTP_RESPONSE_UNSUPPORTED", category: "validation" });
			expect(error.message).not.toContain("tok_live_123");
		});

		it("refuses JSON that is not UTF-8", async () => {
			server.handle((_request, response) => send(response, 200, "application/json", Buffer.from([0x22, 0xff, 0xfe, 0x22])));

			expect(await failure({ url: server.url() })).toMatchObject({ code: "HTTP_RESPONSE_UNSUPPORTED", category: "validation" });
		});

		it("refuses a body that cannot be stored: a NUL character, a key named __proto__", async () => {
			server.handle((_request, response) => send(response, 200, "text/plain", "a\u0000b"));
			expect(await failure({ url: server.url() })).toMatchObject({ code: "HTTP_RESPONSE_UNSUPPORTED", category: "validation" });

			server.handle((_request, response) => send(response, 200, "application/json", '{"text": "a\\u0000b"}'));
			expect(await failure({ url: server.url() })).toMatchObject({ code: "HTTP_RESPONSE_UNSUPPORTED", category: "validation" });

			server.handle((_request, response) => send(response, 200, "application/json", '{"__proto__": {"admin": true}}'));
			expect(await failure({ url: server.url() })).toMatchObject({ code: "HTTP_RESPONSE_UNSUPPORTED", category: "validation" });
		});

		it("takes a body of 200 KB", async () => {
			server.handle((_request, response) => send(response, 200, "text/plain", "x".repeat(200 * 1024)));

			const { output } = await runOk(node, { url: server.url() }, {});

			expect((output as { body: string }).body).toHaveLength(200 * 1024);
		});

		it("refuses a body of more than 256 KB as too large", async () => {
			server.handle((_request, response) => send(response, 200, "text/plain", "x".repeat(300 * 1024)));

			const error = await failure({ url: server.url() });

			expect(error).toMatchObject({ code: "HTTP_RESPONSE_TOO_LARGE", category: "too_large" });
			expect(error.message).toContain(server.host);
		});

		it("refuses an answer that is within 256 KB as it arrives and beyond it as JSON", async () => {
			// 150,000 quotes are 300,000 bytes once they are escaped.
			server.handle((_request, response) => send(response, 200, "text/plain", '"'.repeat(150_000)));

			expect(await failure({ url: server.url() })).toMatchObject({ code: "HTTP_RESPONSE_TOO_LARGE", category: "too_large" });
		});

		it("stops reading a body that does not end", async () => {
			const total = 64 * 1024 * 1024;
			let written = 0;
			server.handle((_request, response) => {
				response.writeHead(200, { "content-type": "text/plain" });
				const chunk = "x".repeat(64 * 1024);
				const pump = (): void => {
					while (!response.destroyed && written < total) {
						written += chunk.length;
						if (!response.write(chunk)) {
							response.once("drain", pump);
							return;
						}
					}
					if (!response.destroyed) response.end();
				};
				pump();
			});

			const error = await failure({ url: server.url() });

			expect(error).toMatchObject({ code: "HTTP_RESPONSE_TOO_LARGE", category: "too_large" });
			expect(written).toBeLessThan(total);
		});

		it("counts a compressed body by what it unpacks to", async () => {
			const packed = gzipSync(Buffer.alloc(4 * 1024 * 1024, "a"));
			expect(packed.length).toBeLessThan(16 * 1024);
			server.handle((_request, response) => send(response, 200, "text/plain", packed, { "content-encoding": "gzip" }));

			expect(await failure({ url: server.url() })).toMatchObject({ code: "HTTP_RESPONSE_TOO_LARGE", category: "too_large" });
		});

		it("unpacks a compressed body", async () => {
			server.handle((_request, response) => send(response, 200, "application/json", gzipSync('{"packed": true}'), { "content-encoding": "gzip" }));

			expect((await runOk(node, { url: server.url() }, {})).output).toMatchObject({ body: { packed: true } });
		});

		it("refuses an answer whose headers are too large", async () => {
			server.handle((_request, response) => send(response, 200, "text/plain", "ok", { "x-big": "a".repeat(40_000) }));

			expect(await failure({ url: server.url() })).toMatchObject({ code: "HTTP_RESPONSE_TOO_LARGE", category: "too_large" });
		});

		it("writes the header names in lower case and joins a header that comes twice", async () => {
			server.handle((_request, response) => {
				response.writeHead(200, [
					["Content-Type", "text/plain"],
					["X-Rate-Limit", "100"],
					["Vary", "Accept"],
					["Vary", "Origin"],
				]);
				response.end("ok");
			});

			const { output } = await runOk(node, { url: server.url() }, {});

			expect((output as { headers: Record<string, string> }).headers).toMatchObject({ "content-type": "text/plain", "x-rate-limit": "100", vary: "Accept, Origin" });
		});

		it("stores a cookie the server sets as [REDACTED]", async () => {
			server.handle((_request, response) => {
				response.writeHead(200, [
					["Content-Type", "text/plain"],
					["Set-Cookie", "session=s3cr3t; HttpOnly"],
					["Set-Cookie", "csrf=t0k3n"],
				]);
				response.end("ok");
			});

			const { output } = await runOk(node, { url: server.url() }, {});

			expect((output as { headers: Record<string, string> }).headers["set-cookie"]).toBe("[REDACTED]");
			expect(JSON.stringify(output)).not.toContain("s3cr3t");
			expect(JSON.stringify(output)).not.toContain("t0k3n");
		});
	});

	describe("the status (decisions F6, F49, F50)", () => {
		it.each([
			[400, "client_error"],
			[401, "client_error"],
			[403, "client_error"],
			[404, "client_error"],
			[409, "client_error"],
			[422, "client_error"],
			[408, "timeout"],
			[429, "rate_limited"],
			[500, "server_error"],
			[502, "server_error"],
			[503, "server_error"],
			[504, "server_error"],
		])("fails the step on a %i as %s", async (status, category) => {
			server.handle((_request, response) => json(response, status, { error: "boom" }));

			const error = await failure({ url: server.url("/orders") });

			expect(error).toBeInstanceOf(HttpRequestError);
			expect(error).toMatchObject({ code: "HTTP_ERROR_STATUS", category });
			expect(error.message).toBe(`GET ${server.host} answered ${status}`);
		});

		it("names the method, the host, and the status in the error, and nothing of the URL or the body", async () => {
			server.handle((_request, response) => json(response, 422, { error: "card 4111 declined" }));

			const error = await failure({ method: "POST", url: server.url("/charges/ch_123?api_key=hunter2"), body: { card: "4111" } });

			expect(error.message).toBe(`POST ${server.host} answered 422`);
		});

		it("answers a failing status as the output when the config says so", async () => {
			server.handle((request, response) => json(response, request.url === "/missing" ? 404 : 500, { error: "boom" }));

			expect((await runOk(node, { url: server.url("/missing"), failOnErrorStatus: false }, {})).output).toMatchObject({ status: 404, body: { error: "boom" } });
			expect((await runOk(node, { url: server.url("/broken"), failOnErrorStatus: false }, {})).output).toMatchObject({ status: 500, body: { error: "boom" } });
		});

		it("fails the step on a 3xx it cannot follow, and answers it as the output when the config says so", async () => {
			server.handle((_request, response) => {
				response.writeHead(304);
				response.end();
			});

			expect(await failure({ url: server.url() })).toMatchObject({ code: "HTTP_ERROR_STATUS", category: "client_error" });
			expect((await runOk(node, { url: server.url(), failOnErrorStatus: false }, {})).output).toMatchObject({ status: 304, body: null });
		});

		describe("Retry-After (decisions F19, F46)", () => {
			it.each([429, 503])("hands on the seconds a %i asks to wait", async (status) => {
				server.handle((_request, response) => json(response, status, {}, { "retry-after": "120" }));

				expect((await failure({ url: server.url() })).retryAfterMs).toBe(120_000);
			});

			it("reads a time against the time the answer states", async () => {
				server.handle((_request, response) => json(response, 429, {}, { date: "Wed, 21 Oct 2026 07:28:00 GMT", "retry-after": "Wed, 21 Oct 2026 07:30:00 GMT" }));

				expect((await failure({ url: server.url() })).retryAfterMs).toBe(120_000);
			});

			it("reads a time against the clock when the answer states none", async () => {
				server.handle((_request, response) => {
					response.sendDate = false;
					json(response, 503, {}, { "retry-after": new Date(Date.now() + 60_000).toUTCString() });
				});

				const { retryAfterMs } = await failure({ url: server.url() });

				expect(retryAfterMs).toBeGreaterThan(50_000);
				expect(retryAfterMs).toBeLessThanOrEqual(60_000);
			});

			it("hands on no wait for a time that has passed", async () => {
				server.handle((_request, response) => json(response, 429, {}, { date: "Wed, 21 Oct 2026 07:28:00 GMT", "retry-after": "Wed, 21 Oct 2026 07:00:00 GMT" }));

				expect((await failure({ url: server.url() })).retryAfterMs).toBe(0);
			});

			it.each(["soon", "-5", "1.5", "12 seconds", "2026-10-21T07:30:00Z", ""])("hands on nothing for the value %j", async (value) => {
				server.handle((_request, response) => json(response, 429, {}, { "retry-after": value }));

				const error = await failure({ url: server.url() });

				expect(error).toMatchObject({ code: "HTTP_ERROR_STATUS", category: "rate_limited" });
				expect(error.retryAfterMs).toBeUndefined();
			});

			it("hands on nothing when the header is absent, and for any other status", async () => {
				server.handle((_request, response) => json(response, 429, {}));
				expect((await failure({ url: server.url() })).retryAfterMs).toBeUndefined();

				server.handle((_request, response) => json(response, 500, {}, { "retry-after": "120" }));
				expect((await failure({ url: server.url() })).retryAfterMs).toBeUndefined();

				server.handle((_request, response) => json(response, 404, {}, { "retry-after": "120" }));
				expect((await failure({ url: server.url() })).retryAfterMs).toBeUndefined();
			});
		});
	});

	describe("timeouts and the network", () => {
		it("fails the step as a timeout when the server does not answer in time", async () => {
			server.handle(() => {});

			const started = Date.now();
			const error = await failure({ url: server.url(), timeoutMs: 200 });

			expect(error).toMatchObject({ code: "HTTP_TIMEOUT", category: "timeout" });
			expect(error.message).toBe(`GET ${server.host} did not answer within 200 ms`);
			expect(Date.now() - started).toBeLessThan(5_000);
		});

		it("counts the reading of the body into the time", async () => {
			server.handle((_request, response) => {
				response.writeHead(200, { "content-type": "text/plain" });
				response.write("the beginning");
			});

			expect(await failure({ url: server.url(), timeoutMs: 200 })).toMatchObject({ code: "HTTP_TIMEOUT", category: "timeout" });
		});

		it("fails the step as a network failure when nothing listens", async () => {
			const port = await closedPort();
			const elsewhere = createHttpRequestNode({ allowedPrivateHosts: [`127.0.0.1:${port}`] });

			const error = (await runError(elsewhere, { url: `http://127.0.0.1:${port}/` }, {})) as Failure;

			expect(error).toMatchObject({ code: "HTTP_NETWORK_ERROR", category: "network" });
			expect(error.message).toContain(`GET 127.0.0.1:${port}`);
		});

		it("fails the step as a network failure when the connection is cut", async () => {
			server.handle((_request, response) => response.destroy());

			expect(await failure({ url: server.url() })).toMatchObject({ code: "HTTP_NETWORK_ERROR", category: "network" });
		});

		it("fails the step as a network failure when the name does not resolve", async () => {
			const error = await failure({ url: "https://missing.test/orders" });

			expect(error).toMatchObject({ code: "HTTP_NETWORK_ERROR", category: "network" });
			expect(error.message).toContain("missing.test");
			expect(resolved).toEqual(["missing.test"]);
		});

		it("stops when the signal of the step is aborted, and fails with the reason of the signal", async () => {
			server.handle(() => {});
			const controller = new AbortController();
			const reason = new TinyFlowError("ATTEMPT_CANCELED", "The run was canceled", { category: "canceled" });
			setTimeout(() => controller.abort(reason), 100);

			const started = Date.now();
			const error = await runError(node, { url: server.url() }, {}, { context: { signal: controller.signal } });

			expect(error).toBe(reason);
			expect(Date.now() - started).toBeLessThan(5_000);
		});

		it("sends nothing when the signal is aborted already", async () => {
			const controller = new AbortController();
			const reason = new TinyFlowError("ATTEMPT_CANCELED", "The run was canceled", { category: "canceled" });
			controller.abort(reason);

			expect(await runError(node, { url: server.url() }, {}, { context: { signal: controller.signal } })).toBe(reason);
			expect(server.requests).toHaveLength(0);
		});
	});

	describe("redirects (decisions F23, F51)", () => {
		// `/hop/3` redirects to `/hop/2`, and so on down to `/hop/0`, which answers.
		const hops = (status = 302) => {
			server.handle((request, response) => {
				const left = Number(/^\/hop\/(\d+)$/.exec(request.url)?.[1] ?? 0);
				if (left > 0) {
					response.writeHead(status, { location: `/hop/${left - 1}` });
					response.end("moved");
					return;
				}
				json(response, 200, { method: request.method, body: request.body });
			});
		};

		it.each([301, 302, 303, 307, 308])("follows a %i and answers what the last request got", async (status) => {
			hops(status);

			const { output } = await runOk(node, { url: server.url("/hop/2") }, {});

			expect(output).toMatchObject({ status: 200, body: { method: "GET" } });
			expect(server.requests.map((request) => request.url)).toEqual(["/hop/2", "/hop/1", "/hop/0"]);
		});

		it("follows a location that is a whole URL, and one that is relative to the request", async () => {
			server.handle((request, response) => {
				if (request.url === "/a/start") {
					response.writeHead(302, { location: "../b/next?step=2" });
					response.end();
				} else if (request.url === "/b/next?step=2") {
					response.writeHead(302, { location: server.url("/c/last") });
					response.end();
				} else {
					json(response, 200, { at: request.url });
				}
			});

			expect((await runOk(node, { url: server.url("/a/start") }, {})).output).toMatchObject({ body: { at: "/c/last" } });
		});

		it("follows five redirects", async () => {
			hops();

			expect((await runOk(node, { url: server.url("/hop/5") }, {})).output).toMatchObject({ status: 200 });
			expect(server.requests).toHaveLength(6);
		});

		it("fails the step on a sixth redirect", async () => {
			hops();

			const error = await failure({ url: server.url("/hop/6") });

			expect(error).toMatchObject({ code: "HTTP_TOO_MANY_REDIRECTS", category: "client_error" });
			expect(error.message).toContain(server.host);
			expect(server.requests).toHaveLength(6);
		});

		it.each([301, 302, 303])("sends a GET without the body after a %i that answered a POST", async (status) => {
			hops(status);

			const { output } = await runOk(node, { method: "POST", url: server.url("/hop/1"), headers: { "X-Keep": "yes" }, body: { a: 1 } }, {});

			expect(output).toMatchObject({ body: { method: "GET", body: "" } });
			const [first, second] = server.requests;
			expect(first).toMatchObject({ method: "POST", body: '{"a":1}' });
			expect(first.headers["idempotency-key"]).toBe("run-1:node-1");
			expect(second.headers["content-type"]).toBeUndefined();
			expect(second.headers["content-length"]).toBeUndefined();
			expect(second.headers["idempotency-key"]).toBeUndefined();
			expect(second.headers["x-keep"]).toBe("yes");
		});

		it("keeps PUT and DELETE after a 301 and a 302, and turns them into GET after a 303", async () => {
			hops(302);
			expect((await runOk(node, { method: "PUT", url: server.url("/hop/1"), body: { a: 1 } }, {})).output).toMatchObject({ body: { method: "PUT", body: '{"a":1}' } });

			hops(301);
			expect((await runOk(node, { method: "DELETE", url: server.url("/hop/1") }, {})).output).toMatchObject({ body: { method: "DELETE" } });

			hops(303);
			expect((await runOk(node, { method: "PUT", url: server.url("/hop/1"), body: { a: 1 } }, {})).output).toMatchObject({ body: { method: "GET", body: "" } });
		});

		it.each([307, 308])("keeps the method, the body, and the idempotency key after a %i", async (status) => {
			hops(status);

			const { output } = await runOk(node, { method: "POST", url: server.url("/hop/1"), body: { a: 1 } }, {});

			expect(output).toMatchObject({ body: { method: "POST", body: '{"a":1}' } });
			expect(server.requests[1].headers["content-type"]).toBe("application/json");
			expect(server.requests[1].headers["idempotency-key"]).toBe("run-1:node-1");
		});

		it("keeps HEAD a HEAD after a 303", async () => {
			hops(303);

			await runOk(node, { method: "HEAD", url: server.url("/hop/1") }, {});

			expect(server.requests.map((request) => request.method)).toEqual(["HEAD", "HEAD"]);
		});

		const secrets = { Authorization: "Bearer s3cr3t", Cookie: "session=abc", "Proxy-Authorization": "Basic abc", "X-Api-Version": "2" };

		it("drops the headers that identify the caller when a redirect leaves the origin", async () => {
			server.handle((request, response) => {
				if (request.url === "/start") {
					// The same server by its address: another host, so another origin.
					response.writeHead(302, { location: server.url("/elsewhere") });
					response.end();
					return;
				}
				json(response, 200, {});
			});

			await runOk(node, { url: `http://api.test:${server.port}/start`, headers: secrets }, {});

			const [first, second] = server.requests;
			expect(first.headers).toMatchObject({ authorization: "Bearer s3cr3t", cookie: "session=abc", "proxy-authorization": "Basic abc" });
			expect(second.headers.host).toBe(server.host);
			expect(second.headers.authorization).toBeUndefined();
			expect(second.headers.cookie).toBeUndefined();
			expect(second.headers["proxy-authorization"]).toBeUndefined();
			expect(second.headers["x-api-version"]).toBe("2");
		});

		it("keeps them when a redirect stays in the origin", async () => {
			hops();

			await runOk(node, { url: server.url("/hop/1"), headers: secrets }, {});

			expect(server.requests[1].headers).toMatchObject({ authorization: "Bearer s3cr3t", cookie: "session=abc", "x-api-version": "2" });
		});

		it.each([
			["an address that is not called", "http://169.254.169.254/latest/meta-data/", "169.254.169.254"],
			["an address of the machine itself", "http://127.0.0.1:1/", "127.0.0.1"],
			["a name that resolves to a private address", "http://private.test/", "private.test"],
			["the name localhost", "http://localhost/admin", "localhost"],
			["a URL that is not http or https", "ftp://example.com/file", "ftp"],
			["a URL that carries a password", "https://ada:s3cr3t@example.com/", "example.com"],
		])("does not follow a redirect to %s", async (_what, location, named) => {
			server.handle((_request, response) => {
				response.writeHead(302, { location });
				response.end();
			});

			const error = await failure({ url: server.url("/start") });

			expect(error).toMatchObject({ code: "HTTP_ADDRESS_REFUSED", category: "refused" });
			expect(error.message).toContain(named);
			expect(error.message).not.toContain("s3cr3t");
			expect(server.requests).toHaveLength(1);
		});

		it("follows a redirect to a host and port that is an exception", async () => {
			server.handle((request, response) => {
				if (request.url === "/start") {
					response.writeHead(307, { location: `http://other.test:${server.port}/there` });
					response.end();
					return;
				}
				json(response, 200, { host: request.headers.host });
			});

			expect((await runOk(node, { url: server.url("/start") }, {})).output).toMatchObject({ body: { host: `other.test:${server.port}` } });
		});

		it("answers a redirect as the output when the config says not to follow", async () => {
			hops();

			const { output } = await runOk(node, { url: server.url("/hop/3"), followRedirects: false }, {});

			expect(output).toMatchObject({ status: 302, headers: { location: "/hop/2" } });
			expect(server.requests).toHaveLength(1);
		});

		it("fails the step on a redirect that names no location", async () => {
			server.handle((_request, response) => {
				response.writeHead(302);
				response.end();
			});

			expect(await failure({ url: server.url() })).toMatchObject({ code: "HTTP_ERROR_STATUS", category: "client_error" });
		});

		it("fails the step on a location that is not a URL", async () => {
			server.handle((_request, response) => {
				response.writeHead(302, { location: "http://" });
				response.end();
			});

			expect(await failure({ url: server.url() })).toMatchObject({ code: "HTTP_RESPONSE_UNSUPPORTED", category: "validation" });
		});

		it("holds the whole chain of redirects to the one timeout", async () => {
			server.handle((request, response) => {
				const left = Number(/^\/hop\/(\d+)$/.exec(request.url)?.[1] ?? 0);
				setTimeout(() => {
					response.writeHead(302, { location: `/hop/${left + 1}` });
					response.end();
				}, 150);
			});

			expect(await failure({ url: server.url("/hop/0"), timeoutMs: 400 })).toMatchObject({ code: "HTTP_TIMEOUT", category: "timeout" });
			expect(server.requests.length).toBeLessThanOrEqual(4);
		});
	});

	describe("addresses that are not called (decisions F25, F48)", () => {
		it.each([
			["http://127.0.0.1/", "127.0.0.1"],
			["http://127.0.0.1:8080/admin", "127.0.0.1"],
			["http://127.8.9.10/", "127.8.9.10"],
			["http://10.0.0.5/", "10.0.0.5"],
			["http://172.16.0.1/", "172.16.0.1"],
			["http://172.31.255.255/", "172.31.255.255"],
			["http://192.168.1.1/", "192.168.1.1"],
			["http://169.254.169.254/latest/meta-data/", "169.254.169.254"],
			["http://100.64.0.1/", "100.64.0.1"],
			["http://0.0.0.0/", "0.0.0.0"],
			["http://192.0.2.1/", "192.0.2.1"],
			["http://198.18.0.1/", "198.18.0.1"],
			["http://224.0.0.1/", "224.0.0.1"],
			["http://240.0.0.1/", "240.0.0.1"],
			["http://255.255.255.255/", "255.255.255.255"],
			["http://[::1]/", "::1"],
			["http://[::]/", "::"],
			["http://[fe80::1]/", "fe80::1"],
			["http://[fd00::1]/", "fd00::1"],
			["http://[ff02::1]/", "ff02::1"],
			["http://[2001:db8::1]/", "2001:db8::1"],
			["http://[::ffff:127.0.0.1]/", "::ffff:7f00:1"],
			["http://[::ffff:10.0.0.1]/", "::ffff:a00:1"],
			["http://[64:ff9b::a00:1]/", "64:ff9b::a00:1"],
			["http://[2002:a00:1::1]/", "2002:a00:1::1"],
			// Other ways to write 127.0.0.1
			["http://2130706433/", "127.0.0.1"],
			["http://0x7f.1/", "127.0.0.1"],
			["http://0177.0.0.1/", "127.0.0.1"],
			["http://localhost/", "localhost"],
			["http://app.localhost:3000/", "app.localhost"],
		])("refuses %s when a run renders it, and names the host", async (url, host) => {
			const error = await failure({ url: "{{ input.url }}" }, { url });

			expect(error).toBeInstanceOf(HttpRequestError);
			expect(error).toMatchObject({ code: "HTTP_ADDRESS_REFUSED", category: "refused" });
			expect(error.message).toContain(host);
			expect(resolved).toEqual([]);
		});

		it.each([
			["private.test", "private"],
			["home.test", "private"],
			["loopback.test", "loopback"],
			["metadata.test", "link-local"],
			["loopback6.test", "loopback"],
			["local6.test", "private"],
			["linklocal6.test", "link-local"],
			["mapped.test", "private"],
		])("refuses the name %s, which resolves to an address that is %s", async (hostname, word) => {
			const error = await failure({ url: `http://${hostname}:${server.port}/orders` });

			expect(error).toMatchObject({ code: "HTTP_ADDRESS_REFUSED", category: "refused" });
			expect(error.message).toContain(hostname);
			expect(error.message).toContain(word);
			expect(resolved).toEqual([hostname]);
			expect(server.requests).toHaveLength(0);
		});

		it("refuses a name that resolves to a public address first and a private one second", async () => {
			const error = await failure({ url: "https://mixed.test/orders" });

			expect(error).toMatchObject({ code: "HTTP_ADDRESS_REFUSED", category: "refused" });
			expect(error.message).toContain("mixed.test");
		});

		it("names the host in the refusal of a name, and not the address it resolves to", async () => {
			const error = await failure({ url: "http://private.test/orders?api_key=hunter2" });

			expect(error.message).toBe("GET private.test was not sent: private.test resolves to a private address");
		});

		it("is not tried again by the default policy", () => {
			expect(httpRequestNode.defaultRetry?.retryOn).not.toContain("refused");
		});

		describe("exceptions (decision F7)", () => {
			it("calls an address and port that is an exception", async () => {
				expect((await runOk(node, { url: server.url() }, {})).output).toMatchObject({ status: 200 });
				expect(resolved).toEqual([]);
			});

			it("calls a name and port that is an exception, at the address the name resolves to", async () => {
				expect((await runOk(node, { url: `http://api.test:${server.port}/orders` }, {})).output).toMatchObject({ status: 200 });
				expect(server.requests[0].headers.host).toBe(`api.test:${server.port}`);
			});

			it("holds an exception to its port", async () => {
				const other = server.port === 8080 ? 8081 : 8080;

				expect(await failure({ url: "{{ input.url }}" }, { url: `http://127.0.0.1:${other}/` })).toMatchObject({ code: "HTTP_ADDRESS_REFUSED" });
				expect(await failure({ url: `http://api.test:${other}/` })).toMatchObject({ code: "HTTP_ADDRESS_REFUSED" });
			});

			it("holds an exception to the host as the URL writes it", async () => {
				// The same address and port as the exception `api.test:<port>`, by another name.
				expect(await failure({ url: `http://loopback.test:${server.port}/` })).toMatchObject({ code: "HTTP_ADDRESS_REFUSED" });
				expect(server.requests).toHaveLength(0);
			});

			it("has none unless they are stated", async () => {
				expect((await runError(httpRequestNode, { url: "{{ input.url }}" }, { url: server.url() })) as Failure).toMatchObject({ code: "HTTP_ADDRESS_REFUSED", category: "refused" });
				expect(server.requests).toHaveLength(0);
			});
		});
	});

	describe("the idempotency key (decisions F14, F53)", () => {
		it.each(["POST", "PUT", "PATCH", "DELETE"])("sends the key of the step with a %s", async (method) => {
			await runOk(node, { method, url: server.url() }, {}, { context: { idempotencyKey: "run-9:node-4" } });

			expect(server.requests[0].headers["idempotency-key"]).toBe("run-9:node-4");
		});

		it.each(["GET", "HEAD"])("sends none with a %s", async (method) => {
			await runOk(node, { method, url: server.url() }, {});

			expect(server.requests[0].headers["idempotency-key"]).toBeUndefined();
		});

		it("sends the same key with a second attempt", async () => {
			await runOk(node, { method: "POST", url: server.url() }, {}, { context: { attempt: 1 } });
			await runOk(node, { method: "POST", url: server.url() }, {}, { context: { attempt: 2 } });

			expect(server.requests[0].headers["idempotency-key"]).toBe("run-1:node-1");
			expect(server.requests[1].headers["idempotency-key"]).toBe("run-1:node-1");
		});

		it("sends none when the config switches it off", async () => {
			await runOk(node, { method: "POST", url: server.url(), idempotencyKey: { enabled: false } }, {});

			expect(server.requests[0].headers["idempotency-key"]).toBeUndefined();
		});

		it("sends it in the header the config names", async () => {
			await runOk(node, { method: "POST", url: server.url(), idempotencyKey: { header: "X-Request-Id" } }, {});

			expect(server.requests[0].headers["x-request-id"]).toBe("run-1:node-1");
			expect(server.requests[0].headers["idempotency-key"]).toBeUndefined();
		});

		it("leaves the header alone when the config states it itself", async () => {
			await runOk(node, { method: "POST", url: server.url(), headers: { "idempotency-key": "order-{{ input.id }}" } }, { id: 7 });

			expect(server.requests[0].headers["idempotency-key"]).toBe("order-7");
		});
	});

	describe("log records (decision F50)", () => {
		const capture = (): { logs: NodeLogRecord[]; options: RunOptions } => {
			const logs: NodeLogRecord[] = [];
			return { logs, options: { context: { logger: { log: (record) => logs.push(record) } } } };
		};

		it("writes one record for a request: the method, the host, the status, and the time it took", async () => {
			const { logs } = await runOk(node, { method: "POST", url: server.url("/charges/ch_123?api_key=hunter2"), headers: { Authorization: "Bearer s3cr3t" }, body: { card: "4111" } }, {});

			expect(logs).toEqual([
				{
					level: "info",
					message: "HTTP request",
					data: { method: "POST", host: server.host, status: 200, durationMs: expect.any(Number) },
					runId: "run-1",
					nodeId: "node-1",
					attempt: 1,
				},
			]);
			expect(JSON.stringify(logs)).not.toMatch(/hunter2|s3cr3t|4111|ch_123/);
		});

		it("writes one record for every request of a chain of redirects", async () => {
			server.handle((request, response) => {
				if (request.url === "/start") {
					response.writeHead(303, { location: "/final" });
					response.end();
					return;
				}
				json(response, 200, {});
			});

			const { logs } = await runOk(node, { method: "POST", url: server.url("/start") }, {});

			expect(logs.map((record) => record.data)).toEqual([
				{ method: "POST", host: server.host, status: 303, durationMs: expect.any(Number) },
				{ method: "GET", host: server.host, status: 200, durationMs: expect.any(Number) },
			]);
		});

		it("writes a failing status as a warning, with the beginning of a body that is text", async () => {
			server.handle((_request, response) => json(response, 500, { error: "boom", token: "tok_live_123", detail: "x".repeat(3000) }));
			const { logs, options } = capture();

			await failure({ url: server.url() }, {}, options);

			expect(logs).toHaveLength(1);
			expect(logs[0]).toMatchObject({ level: "warn", message: "HTTP request", data: { method: "GET", host: server.host, status: 500 } });
			const { responseBody } = logs[0].data as { responseBody: string };
			expect(responseBody).toContain("boom");
			expect(responseBody).not.toContain("tok_live_123");
			expect(responseBody).toMatch(/^.{1000}…\[truncated \d+ chars\]$/);
		});

		it("makes a line break in such a body visible", async () => {
			server.handle((_request, response) => send(response, 502, "text/plain", "Bad Gateway\n2026-01-01 ERROR forged entry"));
			const { logs, options } = capture();

			await failure({ url: server.url() }, {}, options);

			expect((logs[0].data as { responseBody: string }).responseBody).toBe("Bad Gateway\\n2026-01-01 ERROR forged entry");
		});

		it("leaves a body out of the record when it is not text, or empty", async () => {
			const { logs, options } = capture();

			server.handle((_request, response) => send(response, 500, "image/png", Buffer.from([0x89, 0x50, 0x4e, 0x47])));
			expect(await failure({ url: server.url() }, {}, options)).toMatchObject({ code: "HTTP_ERROR_STATUS" });

			server.handle((_request, response) => send(response, 500, "text/plain", ""));
			await failure({ url: server.url() }, {}, options);

			expect(logs.map((record) => Object.keys(record.data as object))).toEqual([
				["method", "host", "status", "durationMs"],
				["method", "host", "status", "durationMs"],
			]);
		});

		it("writes a failing status as a warning when it is the output, too", async () => {
			server.handle((_request, response) => json(response, 404, { error: "no such order" }));

			const { logs } = await runOk(node, { url: server.url(), failOnErrorStatus: false }, {});

			expect(logs).toHaveLength(1);
			expect(logs[0]).toMatchObject({ level: "warn", data: { status: 404 } });
		});

		it("writes a warning for a request that got no answer, with the code of the failure", async () => {
			server.handle(() => {});
			const { logs, options } = capture();

			await failure({ url: server.url(), timeoutMs: 200 }, {}, options);

			expect(logs).toEqual([
				{
					level: "warn",
					message: "HTTP request",
					data: { method: "GET", host: server.host, durationMs: expect.any(Number), errorCode: "HTTP_TIMEOUT" },
					runId: "run-1",
					nodeId: "node-1",
					attempt: 1,
				},
			]);
		});

		it("writes a warning for a request that was refused before it was sent", async () => {
			const { logs, options } = capture();

			await failure({ url: "http://private.test/orders" }, {}, options);

			expect(logs.map((record) => record.data)).toEqual([{ method: "GET", host: "private.test", durationMs: expect.any(Number), errorCode: "HTTP_ADDRESS_REFUSED" }]);
		});
	});
});
