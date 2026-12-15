import { createServer, type IncomingHttpHeaders, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export interface ReceivedRequest {
	method: string;
	/** The path and the query, as they arrived. */
	url: string;
	headers: IncomingHttpHeaders;
	body: string;
}

export type TestHandler = (request: ReceivedRequest, response: ServerResponse) => void;

export interface TestServer {
	port: number;
	/** `127.0.0.1:<port>`: how an exception names this server. */
	host: string;
	/** A URL of this server by its address. */
	url(path?: string): string;
	/** Every request that arrived since the last `reset`, in order. */
	requests: ReceivedRequest[];
	/** Decides the answers from now on. Without one, the server answers 200 and `{ "ok": true }`. */
	handle(handler: TestHandler): void;
	/** Forgets the requests and the handler. */
	reset(): void;
	close(): Promise<void>;
}

const answerOk: TestHandler = (_request, response) => json(response, 200, { ok: true });

/** A real HTTP server on the loopback address, for the tests of the HTTP Request node. */
export async function startTestServer(): Promise<TestServer> {
	let handler = answerOk;
	const requests: ReceivedRequest[] = [];

	const server: Server = createServer((incoming, response) => {
		const chunks: Buffer[] = [];
		incoming.on("data", (chunk: Buffer) => chunks.push(chunk));
		incoming.on("end", () => {
			const request: ReceivedRequest = {
				method: incoming.method ?? "",
				url: incoming.url ?? "",
				headers: incoming.headers,
				body: Buffer.concat(chunks).toString("utf8"),
			};
			requests.push(request);
			handler(request, response);
		});
	});

	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as AddressInfo;

	return {
		port,
		host: `127.0.0.1:${port}`,
		url: (path = "/") => `http://127.0.0.1:${port}${path}`,
		requests,
		handle(next) {
			handler = next;
		},
		reset() {
			requests.length = 0;
			handler = answerOk;
		},
		close() {
			return new Promise<void>((resolve) => {
				// The client keeps its connections open for the next request.
				server.closeAllConnections();
				server.close(() => resolve());
			});
		},
	};
}

/** Answers with a JSON body. */
export function json(response: ServerResponse, status: number, body: unknown, headers: Record<string, string | string[]> = {}): void {
	response.writeHead(status, { "content-type": "application/json", ...headers });
	response.end(JSON.stringify(body));
}

/** Answers with a body of any content type; `contentType: null` sends none. */
export function send(response: ServerResponse, status: number, contentType: string | null, body: string | Buffer = "", headers: Record<string, string | string[]> = {}): void {
	response.writeHead(status, contentType === null ? headers : { "content-type": contentType, ...headers });
	response.end(body);
}

/** A port of the loopback address that nothing listens on. */
export async function closedPort(): Promise<number> {
	const server = createServer();
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as AddressInfo;
	await new Promise<void>((resolve) => server.close(() => resolve()));
	return port;
}
