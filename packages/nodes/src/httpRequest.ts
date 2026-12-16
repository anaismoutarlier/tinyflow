import { z } from "zod";
import { fetch, type Dispatcher, type Response } from "undici";
import { isAllowedDestination } from "@tinyflow/credentials";
import {
	ExpressionError,
	collectReferences,
	credentialNames,
	isCredentialReference,
	parseTemplate,
	renderSecretTemplate,
	renderTemplate,
	resolveDeep,
	type CredentialReference,
	type ExpressionScope,
	type Template,
} from "@tinyflow/expressions";
import { LIMITS, REDACTED, findJsonProblem, jsonByteLength, sanitizeLogMessage } from "@tinyflow/engine";
import {
	NodeInputError,
	TRANSIENT_ERROR_CATEGORIES,
	TinyFlowError,
	type CredentialResolver,
	type ErrorCategory,
	type KnownCredential,
	type LogLevel,
	type NodeDefinition,
	type NodeExecutionContext,
} from "@tinyflow/schemas";
import { hostAndPort, urlProblem, type UrlProblem } from "./httpAddress.js";
import { AddressRefusedError, createAgents, type HttpAgents, type ResolveName } from "./httpClient.js";
import { JsonSchema, checkTemplates, defineOwn, errorMessage, typeName } from "./shared.js";

export const HTTP_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"] as const;

type HttpMethod = (typeof HTTP_METHODS)[number];

/** The time one request may take, redirects and the reading of the answer included (decision F24). */
export const DEFAULT_HTTP_TIMEOUT_MS = 30_000;
export const MIN_HTTP_TIMEOUT_MS = 100;
export const MAX_HTTP_TIMEOUT_MS = 120_000;

/** Redirects followed before the step fails (decision F24). */
export const MAX_HTTP_REDIRECTS = 5;

export const MAX_HTTP_HEADERS = 100;
export const MAX_HTTP_QUERY_PARAMETERS = 100;

/** The largest body a request sends, as UTF-8 JSON. */
export const MAX_HTTP_REQUEST_BODY_BYTES = 1024 * 1024;

export const DEFAULT_IDEMPOTENCY_HEADER = "Idempotency-Key";

// How much of the body of a failing answer is read for the log record.
const ERROR_BODY_BYTES = 16 * 1024;

const LOG_MESSAGE = "HTTP request";
const USER_AGENT = "TinyFlow";

// A header name as HTTP writes one (RFC 9110, `token`).
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

// Headers that describe the connection or the framing of the message. The
// client sets them from the request it sends; one from a config would be
// ignored, would fail the request, or would let the two disagree.
const CLIENT_HEADERS: ReadonlySet<string> = new Set(["host", "content-length", "transfer-encoding", "connection", "keep-alive", "upgrade", "expect", "te", "trailer"]);

// Methods that change something on the other side: these carry the idempotency key (decision F14).
const WRITING_METHODS: ReadonlySet<string> = new Set(["POST", "PUT", "PATCH", "DELETE"]);

const REDIRECT_STATUSES: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);

// Dropped when a redirect turns a request into a GET: they describe a body that is no longer sent.
const BODY_HEADERS: ReadonlySet<string> = new Set(["content-encoding", "content-language", "content-location", "content-type"]);

// Dropped when a redirect leaves the origin: they identify the caller to the server it wrote to, not to the next one.
const ORIGIN_HEADERS: ReadonlySet<string> = new Set(["authorization", "cookie", "proxy-authorization"]);

// The scheme and the whole authority of a URL, with what ends the authority.
// Whatever a template adds after this cannot change where the request goes.
const WRITTEN_AUTHORITY = /^[a-z][a-z0-9+.-]*:\/\/[^/?#\\]+[/?#\\]/i;

const HeaderNameSchema = z.string().superRefine((name, ctx) => {
	const problem = headerNameProblem(name);
	if (problem) ctx.addIssue({ code: z.ZodIssueCode.custom, message: problem });
});

function headerNameProblem(name: string): string | null {
	if (!HEADER_NAME.test(name)) return "A header name is made of letters, digits, and the characters !#$%&'*+-.^_`|~";
	if (CLIENT_HEADERS.has(name.toLowerCase())) return `The header ${name} is set by the client itself and cannot be stated`;
	return null;
}

function createConfigSchema(allowed: ReadonlySet<string>) {
	return z
		.object({
			method: z.enum(HTTP_METHODS).default("GET"),
			// Text with optional {{ expressions }}. What they render is inserted as it is.
			url: z.string(),
			// Added to the query of the URL, each value encoded. A text value may contain {{ expressions }}.
			query: z
				.record(z.union([z.string(), z.number().finite(), z.boolean()]))
				.refine((query) => Object.keys(query).length <= MAX_HTTP_QUERY_PARAMETERS, { message: `A request takes at most ${MAX_HTTP_QUERY_PARAMETERS} query parameters` })
				.optional(),
			// Each value may contain {{ expressions }}, and {{ credentials.<name> }} with text around it (decision F28).
			headers: z
				.record(z.string())
				.refine((headers) => Object.keys(headers).length <= MAX_HTTP_HEADERS, { message: `A request takes at most ${MAX_HTTP_HEADERS} headers` })
				.optional(),
			// Any JSON, sent as JSON; strings inside it may contain {{ expressions }}.
			body: JsonSchema.optional(),
			// For the whole request: every redirect and the reading of the answer count into it.
			timeoutMs: z.number().int().min(MIN_HTTP_TIMEOUT_MS).max(MAX_HTTP_TIMEOUT_MS).default(DEFAULT_HTTP_TIMEOUT_MS),
			followRedirects: z.boolean().default(true),
			// Off: an answer of 400 or more is the output of the step instead of its failure.
			failOnErrorStatus: z.boolean().default(true),
			// The key of the step, sent with POST, PUT, PATCH, and DELETE so that the other side can recognize a second attempt (decisions F14, F53).
			idempotencyKey: z
				.object({
					enabled: z.boolean().default(true),
					header: HeaderNameSchema.default(DEFAULT_IDEMPOTENCY_HEADER),
				})
				.strict()
				.default({}),
		})
		.strict()
		.superRefine((config, ctx) => {
			const issue = (message: string, path: (string | number)[]) => ctx.addIssue({ code: z.ZodIssueCode.custom, message, path });

			const problem = writtenUrlProblem(config.url, allowed);
			if (problem) issue(problem, ["url"]);

			for (const [name, value] of Object.entries(config.query ?? {})) {
				checkTemplates(value, ctx, ["query", name]);
			}

			const seen = new Set<string>();
			for (const [name, value] of Object.entries(config.headers ?? {})) {
				const nameProblem = headerNameProblem(name) ?? (seen.has(name.toLowerCase()) ? `The header ${name} is stated more than once` : null);
				seen.add(name.toLowerCase());
				if (nameProblem) {
					issue(nameProblem, ["headers", name]);
					continue;
				}
				checkTemplates(value, ctx, ["headers", name]);
			}

			if (config.body !== undefined) {
				if (config.method === "GET" || config.method === "HEAD") {
					issue(`A ${config.method} request has no body`, ["body"]);
				} else {
					checkTemplates(config.body, ctx, ["body"]);
				}
			}
		});
}

export type HttpRequestConfig = z.infer<ReturnType<typeof createConfigSchema>>;

/**
 * Why the `url` of a config can never be called, or null. Checks what is
 * written out: the whole URL when it has no template, and the scheme and the
 * host when the templates come after them. A URL whose host a template takes
 * part in is checked when a run has rendered it.
 */
function writtenUrlProblem(source: string, allowed: ReadonlySet<string>): string | null {
	let template;
	try {
		collectReferences(source);
		template = parseTemplate(source);
	} catch (error) {
		return errorMessage(error);
	}

	const written = writtenPart(template);
	if (written === null) return null;

	let url: URL;
	try {
		url = new URL(written);
	} catch {
		return "The URL must be a whole one, such as https://api.example.com/orders";
	}

	const problem = urlProblem(url, allowed);
	return problem === null ? null : `This URL is not called: ${problem.message}`;
}

// As much of a URL as decides where the request goes, when the config writes
// it out: the whole URL, or its scheme and authority. Null when a template takes part in them.
function writtenPart(template: Template): string | null {
	if (template.parts.every((part) => part.type === "text")) {
		return template.parts.map((part) => (part.type === "text" ? part.value : "")).join("");
	}
	const [first] = template.parts;
	return first.type === "text" ? (WRITTEN_AUTHORITY.exec(first.value)?.[0] ?? null) : null;
}

/**
 * The credentials among these that the `url` of a config is not for, one
 * message each (decision C4). It tells only for a URL whose scheme and host
 * are written out; any other is held against the credential's hosts by the
 * worker, when a run has rendered it.
 */
function credentialProblems(config: HttpRequestConfig, credentials: KnownCredential[]): string[] {
	let url: URL;
	try {
		const written = writtenPart(parseTemplate(config.url));
		if (written === null) return [];
		url = new URL(written);
	} catch {
		// The schema of the config has reported this URL.
		return [];
	}

	const problems: string[] = [];
	for (const credential of credentials) {
		if (isAllowedDestination(url, credential.allowedHosts)) continue;

		const reference = `credentials.${credential.name}`;
		if (url.protocol !== "https:") {
			problems.push(`${reference} is not sent to this URL: a credential is sent over https only`);
		} else {
			problems.push(`${reference} is not sent to ${url.host}, which is not one of its hosts (${credential.allowedHosts.join(", ")})`);
		}
	}
	return problems;
}

/** A request that failed. `retryAfterMs` is what a 429 or a 503 asked to wait, when it said so (decision F46). */
export class HttpRequestError extends TinyFlowError {
	readonly retryAfterMs?: number;

	constructor(code: string, message: string, options: { category: ErrorCategory; cause?: unknown; retryAfterMs?: number }) {
		super(code, message, { category: options.category, cause: options.cause });
		if (options.retryAfterMs !== undefined) {
			this.retryAfterMs = options.retryAfterMs;
		}
	}
}

export interface HttpRequestNodeOptions {
	/**
	 * The exceptions of the installation (decision F7): `host:port` pairs as
	 * `parseAllowedPrivateHosts` answers them. A request to one of them is
	 * sent although its address is not a public one.
	 */
	allowedPrivateHosts?: readonly string[];
	/** Resolves a name to its addresses. The resolver of the operating system when left out. */
	resolve?: ResolveName;
}

// The value of a header that names a credential: the text, with each reference in its place.
// The secret is asked for when a request is sent and is in no request that is kept.
type SecretValue = Array<string | CredentialReference>;

// One request as it is sent: the first one from the config, every later one from a redirect.
interface OutgoingRequest {
	method: HttpMethod;
	url: URL;
	// Names as the config wrote them.
	headers: [name: string, value: string | SecretValue][];
	body: Uint8Array | undefined;
	// The header the node added the key of the step in, in lower case; null when it added none.
	keyHeader: string | null;
}

interface Deadline {
	signal: AbortSignal;
	timedOut(): boolean;
	stop(): void;
}

/**
 * Calls an HTTP API (decisions F23 to F25 and F45 to F53).
 *
 * The node sends one request, follows its redirects itself, and answers
 * `{ status, headers, body }`: JSON parsed, text as text, anything else
 * refused. It reads no more of an answer than a step may hand on.
 *
 * Where a request may go is decided before every connection, the one of a
 * redirect included: see httpAddress.ts for the rule and httpClient.ts for
 * how a name is checked.
 *
 * What it writes down about a request is the method, the host, the status,
 * and the time it took. The path, the query, the headers, and the bodies stay
 * out of the log and out of the error, since any of them may carry a secret.
 * The one exception is the beginning of the body of a failing answer, which
 * goes to the log with credentials removed (decision F50).
 *
 * A header may name a credential (decisions C3, C8, F28). The node asks the
 * resolver of the step for its secret once for every request it sends, a
 * redirect included, and says where that request goes; the resolver refuses a
 * destination the credential is not for, and the step fails before anything
 * is sent there. The secret is put into the request and kept nowhere else.
 */
export function createHttpRequestNode(options: HttpRequestNodeOptions = {}): NodeDefinition<HttpRequestConfig> {
	const allowed: ReadonlySet<string> = new Set(options.allowedPrivateHosts ?? []);
	const agents = createAgents(options.resolve);

	return {
		kind: "httpRequest",
		category: "action",
		configSchema: createConfigSchema(allowed),
		ports: {
			inputs: ["default"],
			outputs: ["default"],
		},
		references(config) {
			return collectReferences([config.url, config.query, config.headers, config.body]);
		},
		secretFields: ["headers.*"],
		credentialProblems,
		// Decision F17: tried three times on the failures that trying again can fix.
		defaultRetry: {
			maxAttempts: 3,
			initialDelayMs: 1000,
			multiplier: 2,
			maxDelayMs: 60_000,
			jitter: "full",
			retryOn: [...TRANSIENT_ERROR_CATEGORIES],
		},
		async execute(config, _input, context) {
			if (context.signal.aborted) throw context.signal.reason;

			const first = buildRequest(config, context, allowed);
			const deadline = startDeadline(config.timeoutMs, context.signal);
			try {
				const output = await exchange(first, config, context, { allowed, agents, deadline });
				return { type: "success", output, selectedPort: "default" };
			} finally {
				deadline.stop();
			}
		},
	};
}

/** The node of an installation without exceptions. */
export const httpRequestNode = createHttpRequestNode();

function buildRequest(config: HttpRequestConfig, context: NodeExecutionContext, allowed: ReadonlySet<string>): OutgoingRequest {
	const { scope } = context;
	const url = renderUrl(config.url, scope);

	const problem = urlProblem(url, allowed);
	if (problem !== null) {
		// The URL of the node itself is its input; the same finding in a redirect is the other side's doing.
		if (problem.kind === "credentials") throw new NodeInputError(`The URL of the request carries a user name or a password; send them in a header instead`);
		throw refusal(notSent(config.method, url, problem));
	}

	for (const [name, value] of Object.entries(config.query ?? {})) {
		url.searchParams.append(name, renderScalar(value, scope, `The query parameter ${JSON.stringify(name)}`));
	}

	const headers: OutgoingRequest["headers"] = [];
	const stated = new Set<string>();
	for (const [name, source] of Object.entries(config.headers ?? {})) {
		if (credentialNames(source).length > 0) {
			const value = renderSecretTemplate(source, scope);
			// The text beside the secret is checked now, before the secret is asked for.
			for (const part of value) {
				if (typeof part === "string") checkHeaderValue(name, part);
			}
			headers.push([name, value]);
		} else {
			const value = renderScalar(source, scope, `The header ${JSON.stringify(name)}`);
			checkHeaderValue(name, value);
			headers.push([name, value]);
		}
		stated.add(name.toLowerCase());
	}
	if (!stated.has("user-agent")) headers.push(["User-Agent", USER_AGENT]);

	let body: Uint8Array | undefined;
	if (config.body !== undefined) {
		body = new TextEncoder().encode(JSON.stringify(resolveDeep(config.body, scope)));
		if (body.byteLength > MAX_HTTP_REQUEST_BODY_BYTES) {
			throw new NodeInputError(`The body of the request is ${body.byteLength} bytes as JSON; the limit is ${MAX_HTTP_REQUEST_BODY_BYTES} bytes`);
		}
		if (!stated.has("content-type")) headers.push(["Content-Type", "application/json"]);
	}

	let keyHeader: string | null = null;
	const { enabled, header } = config.idempotencyKey;
	// A header of that name in the config is the author's own key, and it stays.
	if (enabled && WRITING_METHODS.has(config.method) && !stated.has(header.toLowerCase())) {
		headers.push([header, context.idempotencyKey]);
		keyHeader = header.toLowerCase();
	}

	return { method: config.method, url, headers, body, keyHeader };
}

// Throws for a value that a header cannot carry. The message names the header and never the value.
function checkHeaderValue(name: string, value: string): void {
	// A line break would start a header of the caller's choosing, or a second request.
	if (/[\r\n\0]/.test(value)) throw new NodeInputError(`The header ${JSON.stringify(name)} has a line break or a NUL character in its value`);
	// A header is sent as Latin-1; the client refuses any other character.
	if (/[^\x00-\xff]/.test(value)) throw new NodeInputError(`The header ${JSON.stringify(name)} has a character in its value that a header cannot carry; encode the value first`);
}

/**
 * The headers of a request as they are sent: every credential a header names
 * is asked for now, for the URL of this request (decision F30). The resolver
 * throws when the credential may not be sent there, and then nothing is sent.
 */
async function headersToSend(request: OutgoingRequest, credentials: CredentialResolver): Promise<[string, string][]> {
	const headers: [string, string][] = [];
	for (const [name, value] of request.headers) {
		if (typeof value === "string") {
			headers.push([name, value]);
			continue;
		}

		let text = "";
		for (const part of value) {
			text += isCredentialReference(part) ? await credentials.resolve(part.name, request.url) : part;
		}
		checkHeaderValue(name, text);
		headers.push([name, text]);
	}
	return headers;
}

function renderUrl(source: string, scope: ExpressionScope): URL {
	const value = renderTemplate(source, scope);
	if (typeof value !== "string") {
		// The type only: the value itself may be sensitive, and this message is persisted.
		throw new ExpressionError("EXPR_TYPE_MISMATCH", `The URL of the request must evaluate to a string but got ${typeName(value)}`);
	}
	try {
		return new URL(value);
	} catch {
		// Without the value, as above.
		throw new NodeInputError("The URL of the request is not a whole URL, such as https://api.example.com/orders");
	}
}

// A query parameter or a header: text, or a number or a boolean written as text.
function renderScalar(source: string | number | boolean, scope: ExpressionScope, what: string): string {
	const value = typeof source === "string" ? renderTemplate(source, scope) : source;
	if (typeof value === "string") return value;
	if ((typeof value === "number" && Number.isFinite(value)) || typeof value === "boolean") return String(value);
	throw new NodeInputError(`${what} must evaluate to a string, a number, or a boolean but got ${typeName(value)}`);
}

// One timeout for the whole request, and the signal of the step: whichever comes first stops it.
function startDeadline(timeoutMs: number, stepSignal: AbortSignal): Deadline {
	const controller = new AbortController();
	let timedOut = false;

	const timer = setTimeout(() => {
		timedOut = true;
		controller.abort();
	}, timeoutMs);
	const onAbort = (): void => controller.abort(stepSignal.reason);
	stepSignal.addEventListener("abort", onAbort, { once: true });

	return {
		signal: controller.signal,
		timedOut: () => timedOut,
		stop() {
			clearTimeout(timer);
			stepSignal.removeEventListener("abort", onAbort);
		},
	};
}

interface Exchange {
	allowed: ReadonlySet<string>;
	agents: HttpAgents;
	deadline: Deadline;
}

// Sends the request, follows its redirects, and answers the output of the step.
async function exchange(first: OutgoingRequest, config: HttpRequestConfig, context: NodeExecutionContext, { allowed, agents, deadline }: Exchange): Promise<unknown> {
	let request = first;

	for (let redirects = 0; ; redirects++) {
		const { method } = request;
		const host = request.url.host;
		const started = Date.now();

		const log = (level: LogLevel, data: Record<string, unknown>): void => {
			context.logger.log({ level, message: LOG_MESSAGE, data: { method, host, ...data }, runId: context.runId, nodeId: context.nodeId, attempt: context.attempt });
		};
		// What a failure of the client means, for this request. Never answers: the step ends here.
		const fail = (error: unknown): never => {
			// The worker stopped the step: its reason is the failure, not what the client made of it.
			if (context.signal.aborted) throw context.signal.reason;
			const failure = clientFailure(error, request, redirects > 0, deadline.timedOut() ? config.timeoutMs : null);
			if (failure instanceof HttpRequestError) log("warn", { durationMs: Date.now() - started, errorCode: failure.code });
			throw failure;
		};

		// Before the connection, and for a redirect as for the first request: a credential that is not for this host fails the step here.
		const headers = await headersToSend(request, context.credentials);

		let response: Response;
		try {
			response = await fetch(request.url, {
				method,
				headers,
				body: request.body,
				// The node follows a redirect itself, so that it can check where it leads first.
				redirect: "manual",
				signal: deadline.signal,
				dispatcher: dispatcherFor(request.url, allowed, agents),
			});
		} catch (error) {
			return fail(error);
		}

		const { status } = response;
		const durationMs = Date.now() - started;
		const location = response.headers.get("location");

		if (config.followRedirects && REDIRECT_STATUSES.has(status) && location !== null) {
			log("info", { status, durationMs });
			await discard(response);
			if (redirects >= MAX_HTTP_REDIRECTS) {
				throw new HttpRequestError("HTTP_TOO_MANY_REDIRECTS", `${first.method} ${first.url.host} redirected more than ${MAX_HTTP_REDIRECTS} times`, { category: "client_error" });
			}
			request = redirected(request, status, location, allowed);
			continue;
		}

		// A 3xx that was to be followed and cannot be: no location, or a status that is not a redirect to another URL.
		const failing = status >= 400 || (config.followRedirects && status >= 300);

		if (failing && config.failOnErrorStatus) {
			const responseBody = await errorBodyForLog(response);
			log("warn", responseBody === undefined ? { status, durationMs } : { status, durationMs, responseBody });
			throw new HttpRequestError("HTTP_ERROR_STATUS", `${method} ${host} answered ${status}`, { category: statusCategory(status), retryAfterMs: retryAfterMs(response) });
		}

		log(status >= 400 ? "warn" : "info", { status, durationMs });

		let body: unknown;
		try {
			body = await readBody(response, request);
		} catch (error) {
			if (error instanceof HttpRequestError) throw error;
			return fail(error);
		}
		return toOutput(response, body, request);
	}
}

function dispatcherFor(url: URL, allowed: ReadonlySet<string>, agents: HttpAgents): Dispatcher {
	return allowed.has(hostAndPort(url)) ? agents.unchecked : agents.checked;
}

// The request that follows a redirect, as the fetch standard states it (decision F51).
function redirected(request: OutgoingRequest, status: number, location: string, allowed: ReadonlySet<string>): OutgoingRequest {
	let url: URL;
	try {
		url = new URL(location, request.url);
	} catch {
		throw new HttpRequestError("HTTP_RESPONSE_UNSUPPORTED", `${request.method} ${request.url.host} answered ${status} with a location that is not a URL`, { category: "validation" });
	}

	const problem = urlProblem(url, allowed);
	if (problem !== null) throw refusal(notFollowed(url, problem.kind === "credentials" ? "its URL carries a user name or a password" : problem.message));

	let { method, body, keyHeader } = request;
	let headers = request.headers;

	// A 303 answers "look there", and a 301 or 302 to a POST is treated the same way by every client.
	const toGet = (status === 303 && method !== "GET" && method !== "HEAD") || ((status === 301 || status === 302) && method === "POST");
	if (toGet) {
		const dropped = keyHeader;
		headers = headers.filter(([name]) => !BODY_HEADERS.has(name.toLowerCase()) && name.toLowerCase() !== dropped);
		method = "GET";
		body = undefined;
		keyHeader = null;
	}
	if (url.origin !== request.url.origin) {
		// A header that names a credential stays: whether the next server may have it is asked when the request is sent (decision C8).
		headers = headers.filter(([name, value]) => typeof value !== "string" || !ORIGIN_HEADERS.has(name.toLowerCase()));
	}

	return { method, url, headers, body, keyHeader };
}

function statusCategory(status: number): ErrorCategory {
	if (status === 408) return "timeout";
	if (status === 429) return "rate_limited";
	if (status >= 500) return "server_error";
	return "client_error";
}

const IMF_FIXDATE = /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), (\d{2}) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (\d{4}) (\d{2}):(\d{2}):(\d{2}) GMT$/;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/**
 * How long a 429 or a 503 asks to wait, or undefined when it does not say, or
 * not in a form that can be read (decisions F19, F46). The header states
 * seconds, or a time; a time is read against the time the answer states
 * itself, so that a clock that is off on either side does not matter.
 */
function retryAfterMs(response: Response): number | undefined {
	if (response.status !== 429 && response.status !== 503) return undefined;

	const value = response.headers.get("retry-after")?.trim();
	if (value === undefined) return undefined;

	if (/^\d+$/.test(value)) {
		const ms = Number(value) * 1000;
		return Number.isFinite(ms) ? ms : undefined;
	}

	const time = parseHttpDate(value);
	if (time === null) return undefined;
	const now = parseHttpDate(response.headers.get("date")?.trim() ?? "") ?? Date.now();
	return Math.max(0, time - now);
}

function parseHttpDate(text: string): number | null {
	const match = IMF_FIXDATE.exec(text);
	if (!match) return null;

	const [, day, month, year, hour, minute, second] = match;
	const time = Date.UTC(Number(year), MONTHS.indexOf(month), Number(day), Number(hour), Number(minute), Number(second));
	return Number.isNaN(time) ? null : time;
}

type BodyKind = "json" | "text" | "untyped" | "other";

interface ContentType {
	kind: BodyKind;
	/** `type/subtype` in lower case, or null when the answer states none that can be repeated. */
	mediaType: string | null;
	charset: string | null;
}

const MEDIA_TYPE = /^[a-z0-9!#$&^_.+-]{1,60}\/[a-z0-9!#$&^_.+-]{1,60}$/;

function contentTypeOf(response: Response): ContentType {
	const header = response.headers.get("content-type");
	const stated = (header ?? "").split(";")[0].trim().toLowerCase();
	if (stated === "") return { kind: "untyped", mediaType: null, charset: null };

	const charset = /;\s*charset\s*=\s*"?([^";\s]+)"?/i.exec(header ?? "")?.[1] ?? null;
	// The header is the other side's text: it is repeated only when it has the form of a media type.
	const mediaType = MEDIA_TYPE.test(stated) ? stated : null;

	if (stated === "application/json" || stated.endsWith("+json")) return { kind: "json", mediaType, charset };
	if (stated.startsWith("text/") || stated === "application/xml" || stated.endsWith("+xml") || stated === "application/x-www-form-urlencoded") {
		return { kind: "text", mediaType, charset };
	}
	return { kind: "other", mediaType, charset };
}

/**
 * Reads the body of an answer into what the step stores: JSON parsed, text
 * as text, null for no body. Stops reading at the size a step may hand on,
 * counted after the body is unpacked, and at the first byte of a body that is
 * neither JSON nor text.
 */
async function readBody(response: Response, request: OutgoingRequest): Promise<unknown> {
	const who = `${request.method} ${request.url.host}`;
	const type = contentTypeOf(response);
	const unsupported = (what: string): HttpRequestError => new HttpRequestError("HTTP_RESPONSE_UNSUPPORTED", `${who} answered with ${what}`, { category: "validation" });

	const bytes = await readBytes(response, type.kind === "other" ? 0 : LIMITS.nodeOutputBytes);
	if (bytes === null) {
		if (type.kind === "other") {
			throw unsupported(type.mediaType === null ? "a body that is neither JSON nor text" : `a body of the type ${type.mediaType}, which is neither JSON nor text`);
		}
		throw tooLarge(who);
	}
	if (bytes.byteLength === 0) return null;

	if (type.kind === "json") {
		const text = decode(bytes, "utf-8", true);
		if (text === null) throw unsupported("a body that is not valid JSON: it is not UTF-8");
		try {
			return JSON.parse(text);
		} catch {
			// Without the message of the parser, which repeats a part of the body.
			throw unsupported("a body that is not valid JSON");
		}
	}

	if (type.kind === "untyped") {
		const text = decode(bytes, "utf-8", true);
		if (text === null) throw unsupported("a body without a content type that is not text");
		return text;
	}

	return decode(bytes, type.charset ?? "utf-8", false) ?? decode(bytes, "utf-8", false);
}

// The bytes of a body, or null as soon as there are more than `limit` of them.
async function readBytes(response: Response, limit: number): Promise<Uint8Array | null> {
	if (response.body === null) return new Uint8Array(0);

	const reader = response.body.getReader();
	const chunks: Uint8Array[] = [];
	let size = 0;

	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;

		size += value.byteLength;
		if (size > limit) {
			// Ends the request: the rest of the body is not fetched.
			await reader.cancel().catch(() => undefined);
			return null;
		}
		chunks.push(value);
	}

	const bytes = new Uint8Array(size);
	let offset = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return bytes;
}

// Null for a character set the decoder does not know, and with `fatal` for bytes that are not text in it.
function decode(bytes: Uint8Array, charset: string, fatal: boolean): string | null {
	try {
		return new TextDecoder(charset, { fatal }).decode(bytes);
	} catch {
		return null;
	}
}

// A redirect that is followed, or an answer that is refused: its body is of no use.
async function discard(response: Response): Promise<void> {
	await response.body?.cancel().catch(() => undefined);
}

/**
 * The beginning of the body of a failing answer, for the log record of the
 * request: often the only place that says what was wrong with it (decision
 * F50). Text and JSON only, with credentials removed and cut to the length
 * of a log message. Undefined when there is nothing to show; a body that
 * cannot be read changes nothing about the failure it belongs to.
 */
async function errorBodyForLog(response: Response): Promise<string | undefined> {
	const type = contentTypeOf(response);
	if (type.kind === "other") {
		await discard(response);
		return undefined;
	}

	let bytes: Uint8Array;
	try {
		bytes = await readPrefix(response, ERROR_BODY_BYTES);
	} catch {
		return undefined;
	}
	if (bytes.byteLength === 0) return undefined;

	const text = type.kind === "untyped" ? decode(bytes, "utf-8", true) : (decode(bytes, type.charset ?? "utf-8", false) ?? decode(bytes, "utf-8", false));
	if (text === null || text.includes("\u0000")) return undefined;
	return sanitizeLogMessage(text);
}

// The first `limit` bytes of a body at most.
async function readPrefix(response: Response, limit: number): Promise<Uint8Array> {
	if (response.body === null) return new Uint8Array(0);

	const reader = response.body.getReader();
	const bytes = new Uint8Array(limit);
	let size = 0;

	while (size < limit) {
		const { done, value } = await reader.read();
		if (done) return bytes.subarray(0, size);

		const part = value.subarray(0, limit - size);
		bytes.set(part, size);
		size += part.byteLength;
	}
	await reader.cancel().catch(() => undefined);
	return bytes;
}

// `{ status, headers, body }`, checked to be something a step can store.
function toOutput(response: Response, body: unknown, request: OutgoingRequest): unknown {
	const who = `${request.method} ${request.url.host}`;

	// The client hands the names over in lower case and a header that came more than once as one value.
	const headers: Record<string, unknown> = {};
	for (const [name, value] of response.headers) {
		if (name === "__proto__") continue;
		// A cookie is a credential for the server that set it (decision F24).
		defineOwn(headers, name, name === "set-cookie" ? REDACTED : value);
	}

	const output = { status: response.status, headers, body };

	if (findJsonProblem(output, { maxBytes: Number.MAX_SAFE_INTEGER }) !== null) {
		// Without the finding itself, which names where in the body it is.
		throw new HttpRequestError(
			"HTTP_RESPONSE_UNSUPPORTED",
			`${who} answered with a body that cannot be stored: it has a NUL character, text that is not valid Unicode, or a key named __proto__, or it is nested too deeply`,
			{ category: "validation" },
		);
	}
	if (jsonByteLength(output) > LIMITS.nodeOutputBytes) throw tooLarge(who);

	return output;
}

function tooLarge(who: string): HttpRequestError {
	return new HttpRequestError("HTTP_RESPONSE_TOO_LARGE", `${who} answered with more than ${LIMITS.nodeOutputBytes} bytes, the most a step can hand on`, { category: "too_large" });
}

function refusal(message: string): HttpRequestError {
	return new HttpRequestError("HTTP_ADDRESS_REFUSED", message, { category: "refused" });
}

function notSent(method: string, url: URL, problem: UrlProblem): string {
	// A URL of another scheme may have no host to name.
	return url.host === "" ? `The ${method} request was not sent: ${problem.message}` : `${method} ${url.host} was not sent: ${problem.message}`;
}

function notFollowed(url: URL, problem: string): string {
	return url.host === "" ? `The redirect was not followed: ${problem}` : `The redirect to ${url.host} was not followed: ${problem}`;
}

const TIMEOUT_CODES: ReadonlySet<string> = new Set(["UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT", "ETIMEDOUT"]);
const TOO_LARGE_CODES: ReadonlySet<string> = new Set(["UND_ERR_HEADERS_OVERFLOW", "UND_ERR_RES_EXCEEDED_MAX_SIZE"]);

const NETWORK_PHRASES: Record<string, string> = {
	ENOTFOUND: "the name could not be resolved",
	EAI_AGAIN: "the name could not be resolved",
	ECONNREFUSED: "the connection was refused",
	ECONNRESET: "the connection was closed",
	EPIPE: "the connection was closed",
	UND_ERR_SOCKET: "the connection was closed",
	EHOSTUNREACH: "the host could not be reached",
	ENETUNREACH: "the host could not be reached",
};

/**
 * What a failure of the client means for the step (decision F49). The error
 * names the method and the host and says what went wrong in words of its
 * own: the message of the client may repeat an address or a part of the
 * request. The client's error stays the cause.
 *
 * `timeoutMs` is the timeout of the node when it has run out, else null.
 */
function clientFailure(error: unknown, request: OutgoingRequest, isRedirect: boolean, timeoutMs: number | null): unknown {
	const who = `${request.method} ${request.url.host}`;

	if (timeoutMs !== null) {
		return new HttpRequestError("HTTP_TIMEOUT", `${who} did not answer within ${timeoutMs} ms`, { category: "timeout", cause: error });
	}

	const causes = causeChain(error);

	const refused = causes.find((cause): cause is AddressRefusedError => cause instanceof AddressRefusedError);
	if (refused !== undefined) {
		return refusal(isRedirect ? notFollowed(request.url, refused.message) : `${who} was not sent: ${refused.message}`);
	}
	// The client keeps a list of ports that are never HTTP, such as 25, and sends nothing to them.
	if (causes.some((cause) => cause instanceof Error && cause.message === "bad port")) {
		return refusal(isRedirect ? notFollowed(request.url, "its port is one that HTTP is never spoken on") : `${who} was not sent: its port is one that HTTP is never spoken on`);
	}

	const code = causes.map(codeOf).find((found) => found !== undefined);

	if (code !== undefined && TIMEOUT_CODES.has(code)) {
		return new HttpRequestError("HTTP_TIMEOUT", `${who} did not answer in time`, { category: "timeout", cause: error });
	}
	if (code !== undefined && TOO_LARGE_CODES.has(code)) {
		return new HttpRequestError("HTTP_RESPONSE_TOO_LARGE", `${who} answered with headers that are larger than the client reads`, { category: "too_large", cause: error });
	}
	if (code === undefined && error instanceof TypeError && (error as { cause?: unknown }).cause === undefined) {
		// The client did not take the request as it was built. Nothing was sent, and no second attempt will differ.
		return new NodeInputError(`${who} was not sent: the client did not accept the request`, { cause: error });
	}

	const phrase = code === undefined ? "the request could not be completed" : (NETWORK_PHRASES[code] ?? (isTlsCode(code) ? "the certificate of the server could not be verified" : `the request could not be completed (${code})`));
	return new HttpRequestError("HTTP_NETWORK_ERROR", `${who} failed: ${phrase}`, { category: "network", cause: error });
}

// The error, what caused it, and so on; with the errors of an AggregateError, which a connection to several addresses fails with.
function causeChain(error: unknown): unknown[] {
	const chain: unknown[] = [];
	const visit = (current: unknown, depth: number): void => {
		if (typeof current !== "object" || current === null || depth > 8 || chain.includes(current)) return;
		chain.push(current);

		const { cause, errors } = current as { cause?: unknown; errors?: unknown };
		visit(cause, depth + 1);
		if (Array.isArray(errors)) {
			for (const inner of errors.slice(0, 8)) visit(inner, depth + 1);
		}
	};
	visit(error, 0);
	return chain;
}

// The code of an error of Node.js or of the client: a constant such as ECONNRESET, never text from the other side.
function codeOf(error: unknown): string | undefined {
	const { code } = error as { code?: unknown };
	return typeof code === "string" && /^[A-Z][A-Z0-9_]{1,48}$/.test(code) ? code : undefined;
}

function isTlsCode(code: string): boolean {
	return code.startsWith("ERR_TLS_") || code.includes("CERT") || code === "UNABLE_TO_VERIFY_LEAF_SIGNATURE" || code === "ERR_SSL_WRONG_VERSION_NUMBER";
}
