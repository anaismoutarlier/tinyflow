import type { IncomingHttpHeaders, ServerResponse } from "node:http";
import { createServer, type Server } from "node:https";
import type { AddressInfo } from "node:net";

/**
 * A certificate for a server of the tests, self-signed, for `localhost` and
 * `127.0.0.1`, valid until 2126. A credential is sent over https only
 * (decision C4), so a test that sends one needs a server that speaks it. The
 * key is no secret: it opens nothing but this server.
 */
export const TEST_SERVER_KEY = `-----BEGIN PRIVATE KEY-----
MIIEvAIBADANBgkqhkiG9w0BAQEFAASCBKYwggSiAgEAAoIBAQCts5d0+T0xGBhv
ByX4DbKFbah7h3HfZLU2Rz7gFcIKCpVRqEferYCLtoB21i3g9soM6HVyBA68Ct3E
GMPcDO06ZpfiLtxAa0i4lGnXDBBeJ4BaqaaSli8gOxFVIupO6QhoE0Qv+QSV+uDC
jyKt2r8irGCBNoFaEdgFbC5CWI9YABL7JfgdE5mftiyu4k2wJ+Pt12fuPAgP8OJy
T7O1xqTU+08cR1LMLknVl180BM07S2Essy0OhmObYoNrBKzQOkhT2wKS6yQxo5ju
vdEQfxOyrOkaRBh68dm5ZrP8/ZAGp6sWzl7L/KHErGoYpifDTEePb8JBG+yK3giN
zc9y5qVjAgMBAAECggEADlvVrdA6nDfTMT5kh5xOQRRfBJMeOSrAhhOeoXR6/UyB
qmXgRwqNoT79YJV05m9QJYAD0WB/fVDioyau7h5Nb/HyJTrdbx/PO57dHu863SWj
yRrUD7MFg0MOvDxuJQbDcKMDFHofxGwgL0UYx0lZWnroYVYJnFH0SwJ10nsyokIA
XkppdRRiHBqBnO2dFvL+z9nHWZTMmcm1eKML7b6VPJdwZFkxA7L9WabVqAWiZkUq
P3qebDR5zKIbzpTn7CS20/r3DFNEg2a+S2zZ+8huwuBKc5m3G4+37ddNkxOibEGm
i72TKUOli1ep2kdRCHV/FZewYFsYQFhcrIBUjdPiQQKBgQDhmMgoaeyb+KLbCKOu
SiB/gTf1fxgCl96tZq6b3qK6ztvHz+y2D/lSu1eJLX3unsfLKDRXw9pLTMI/Vgt0
831KHG5nI5toCqt9AuOTnTwmTPDOPFJqgs5XvLYpem5ORngi4I60Bt2HPeCun3A6
bnNKJM2BBbfPO1VaJMyOmStrIwKBgQDFHGSs05mSz7VqG0hhO4sT3PEj4WsJMq/u
AYQZewR9r21JQ3FM/6+QaY6SGrDPuxWf3P9GYSV9r56pgRTKd18TlwF6+yVC0aO0
JJkUqdgVVhdWY4ww8e7X5HwFnPD0fsI3+rPetcXfe5xBlXXxH1StCGckJRai1Ji5
JLLbGsegwQKBgHjKJxGMdYWlgP0qCQm+4tuiQmYN4LsyuaW6fu8yK4s+SusXZzSs
JOCpMlteojjrhyo9opkDYpRCyxbCaWv7GzBdPLe4lvMEE4Hh1BwrahNPyveB0Nb6
pqTPg/F9fiYnERgLiBzYODC7btvQvnRqwwwF3IqilyI8MJ0NawFG/bplAoGADb90
OiWsEXRRR+xNORLpGWKQoxsG1yZk5OnQJ+LPpmCE89YzYdZ3jU//dKtN5785u+Oz
HlqKPeDw5Quuwoxe4kPnA4feynFKxLbEwo8yFhLiH9FjpspJCV/TUqTmnXb13ueq
gf8VpQe/F0fwaPfxdPwgDYJUuNixKkCoBOYyREECgYB+HrbI3NH8Y32XBeXIer/9
2Y7fXfBHGCwesW5zQSRVzWPhRqZSlUPd+CcjdfXcDCIwE3oigKcsWnOK7wpWL0qp
yckFZM/dDFyNVbexLb9Tl0kXkSpZ36elnxe4cZBP1OlUJC21PaNwKNavPZAM13e7
ls/voT1bbjsZKgRVJMaUJA==
-----END PRIVATE KEY-----
`;

export const TEST_SERVER_CERT = `-----BEGIN CERTIFICATE-----
MIIDPTCCAiWgAwIBAgIUYOINXZTiK3vbTT5NadsQy+M5CnwwDQYJKoZIhvcNAQEL
BQAwHzEdMBsGA1UEAwwUVGlueUZsb3cgdGVzdCBzZXJ2ZXIwIBcNMjYxMjE1MjMx
ODA5WhgPMjEyNjExMjEyMzE4MDlaMB8xHTAbBgNVBAMMFFRpbnlGbG93IHRlc3Qg
c2VydmVyMIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEArbOXdPk9MRgY
bwcl+A2yhW2oe4dx32S1Nkc+4BXCCgqVUahH3q2Ai7aAdtYt4PbKDOh1cgQOvArd
xBjD3AztOmaX4i7cQGtIuJRp1wwQXieAWqmmkpYvIDsRVSLqTukIaBNEL/kElfrg
wo8irdq/IqxggTaBWhHYBWwuQliPWAAS+yX4HROZn7YsruJNsCfj7ddn7jwID/Di
ck+ztcak1PtPHEdSzC5J1ZdfNATNO0thLLMtDoZjm2KDawSs0DpIU9sCkuskMaOY
7r3REH8TsqzpGkQYevHZuWaz/P2QBqerFs5ey/yhxKxqGKYnw0xHj2/CQRvsit4I
jc3PcualYwIDAQABo28wbTAdBgNVHQ4EFgQUpE/UVhtNXrdjGox3hTYZb0dFrwww
HwYDVR0jBBgwFoAUpE/UVhtNXrdjGox3hTYZb0dFrwwwDwYDVR0TAQH/BAUwAwEB
/zAaBgNVHREEEzARgglsb2NhbGhvc3SHBH8AAAEwDQYJKoZIhvcNAQELBQADggEB
ADo6F0m+v3GIHog/4zI4ormpJGOAKjHmTtBO+2H3rER4e1RLRYLQllqa1AlJofBZ
1GCzXTSR0xmNn9Z8e1K5GCewFzWyV/IQq0RpIy+Gf9odvR2iL/l1j+EP7t6XK6+L
/C/ogsgTWnAfrO2oLI7XGFvqx+cY4JHEjkMp6r6WLL96+Ikie2T0bhPkpdQgxLTH
mAz2GXBs5KaZQZtc1giSgugT4uVliBCZeYlXvr7jlEzol9QplzdJCwnP0uOYYU/y
yyxcGnDb6DW4fu6saqray0gMnTH8eQINC8eUAMwKGMTOpZ4NdHR8mgGGnFgOl2pJ
84bSp4N99gEVS1DSMhbedZU=
-----END CERTIFICATE-----
`;

export interface ReceivedRequest {
	method: string;
	/** The path and the query, as they arrived. */
	url: string;
	headers: IncomingHttpHeaders;
	body: string;
}

export type TestHandler = (request: ReceivedRequest, response: ServerResponse) => void;

export interface HttpsTestServer {
	port: number;
	/** `127.0.0.1:<port>`: how a credential's host and an exception name this server. */
	host: string;
	/** `localhost:<port>`: the same server by its name, so another host as a URL tells hosts apart. */
	otherHost: string;
	/** A URL of this server by its address, over https. */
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

/**
 * A real https server on the loopback address, with the certificate above.
 * The client of the tests has to be told to accept it: the test file sets
 * `NODE_TLS_REJECT_UNAUTHORIZED=0` for its own process before the first request.
 */
export async function startHttpsTestServer(): Promise<HttpsTestServer> {
	let handler = answerOk;
	const requests: ReceivedRequest[] = [];

	const server: Server = createServer({ key: TEST_SERVER_KEY, cert: TEST_SERVER_CERT }, (incoming, response) => {
		const chunks: Buffer[] = [];
		incoming.on("data", (chunk: Buffer) => chunks.push(chunk));
		incoming.on("end", () => {
			const request: ReceivedRequest = { method: incoming.method ?? "", url: incoming.url ?? "", headers: incoming.headers, body: Buffer.concat(chunks).toString("utf8") };
			requests.push(request);
			handler(request, response);
		});
	});

	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as AddressInfo;

	return {
		port,
		host: `127.0.0.1:${port}`,
		otherHost: `localhost:${port}`,
		url: (path = "/") => `https://127.0.0.1:${port}${path}`,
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
