import { describe, it, expect } from "vitest";
import {
	ApiErrorCodeSchema,
	CREDENTIAL_MAX_HOSTS,
	CREDENTIAL_SECRET_MAX_LENGTH,
	CREDENTIAL_SECRET_MIN_LENGTH,
	CreateCredentialRequestSchema,
	CredentialInUseDetailSchema,
	CredentialKindSchema,
	CredentialListResponseSchema,
	CredentialMetadataSchema,
	CredentialNameSchema,
	CredentialSecretSchema,
	UpdateCredentialRequestSchema,
} from "../api.js";
import { NodeNameSchema } from "../workflow.js";

const CREDENTIAL_ID = "00000000-0000-4000-8000-000000000c01";
const SECRET = "sk_live_0123456789abcdef";

interface Issue {
	path: Array<string | number>;
	message: string;
}

/** The issues a schema reports for a value; empty when the value is accepted. */
function issues(schema: { safeParse(value: unknown): unknown }, value: unknown): Issue[] {
	const parsed = schema.safeParse(value) as { success: boolean; error?: { issues: Issue[] } };
	return parsed.success ? [] : parsed.error!.issues;
}

const issuePaths = (schema: { safeParse(value: unknown): unknown }, value: unknown): string[] => issues(schema, value).map((issue) => issue.path.join("."));

describe("ApiErrorCodeSchema", () => {
	it.each(["CREDENTIAL_NAME_TAKEN", "CREDENTIALS_NOT_CONFIGURED", "CREDENTIAL_IN_USE"])("knows %s", (code) => {
		expect(ApiErrorCodeSchema.safeParse(code).success).toBe(true);
	});
});

describe("CredentialInUseDetailSchema (decision C11)", () => {
	const detail = { id: "00000000-0000-4000-8000-000000000001", name: "Orders", version: 3 };

	it("is a workflow and the version that refers to the credential", () => {
		expect(CredentialInUseDetailSchema.strict().safeParse(detail).success).toBe(true);
		expect(issuePaths(CredentialInUseDetailSchema, { ...detail, id: "42" })).toEqual(["id"]);
		expect(issuePaths(CredentialInUseDetailSchema, { ...detail, version: 0 })).toEqual(["version"]);
		expect(issuePaths(CredentialInUseDetailSchema, { ...detail, version: 1.5 })).toEqual(["version"]);
		expect(issuePaths(CredentialInUseDetailSchema, { id: detail.id, name: detail.name })).toEqual(["version"]);
	});
});

describe("the limits of decision F27", () => {
	it("are 20 hosts and a secret of 8 to 4,096 characters", () => {
		expect(CREDENTIAL_MAX_HOSTS).toBe(20);
		expect(CREDENTIAL_SECRET_MIN_LENGTH).toBe(8);
		expect(CREDENTIAL_SECRET_MAX_LENGTH).toBe(4096);
	});
});

describe("CredentialKindSchema", () => {
	it("knows one kind, apiKey", () => {
		expect(CredentialKindSchema.options).toEqual(["apiKey"]);
	});
});

// A workflow refers to a credential as credentials.<name> (decision C9), so the name has the shape of a node's name.
describe("CredentialNameSchema", () => {
	it.each(["stripe_live", "_internal", "a", "Key2", "n".repeat(64)])("accepts %s", (name) => {
		expect(CredentialNameSchema.safeParse(name).success).toBe(true);
	});

	it.each([
		["an empty name", ""],
		["65 characters", "n".repeat(65)],
		["a name that starts with a digit", "2fa"],
		["a hyphen", "stripe-live"],
		["a dot", "stripe.live"],
		["a space", "stripe live"],
		["a space around it", " stripe_live "],
		["an accented letter", "clé"],
		["a number", 5],
		["null", null],
	])("refuses %s", (_label, name) => {
		expect(CredentialNameSchema.safeParse(name).success).toBe(false);
	});

	it.each(["__proto__", "prototype", "constructor"])("refuses %s, which would collide with the prototype chain in credentials.<name>", (name) => {
		expect(issues(CredentialNameSchema, name).map((issue) => issue.message)).toEqual(["Credential name is reserved"]);
	});

	it("says what a name may look like, in its own words", () => {
		expect(issues(CredentialNameSchema, "stripe-live")[0].message).toBe("Credential name must start with a letter or underscore and contain only letters, digits, and underscores");
	});

	it("leaves a node's name with the rules and the words it had", () => {
		expect(NodeNameSchema.safeParse("fetch_order").success).toBe(true);
		expect(issues(NodeNameSchema, "fetch-order")[0].message).toBe("Node name must start with a letter or underscore and contain only letters, digits, and underscores");
		expect(issues(NodeNameSchema, "constructor")[0].message).toBe("Node name is reserved");
		expect(NodeNameSchema.safeParse("n".repeat(65)).success).toBe(false);
	});
});

describe("CredentialSecretSchema", () => {
	it.each([
		["8 characters", "12345678"],
		["4,096 characters", "s".repeat(4096)],
		["a space inside", "Bearer abc def"],
		["every printable character of ASCII", "!\"#$%&'()*+,-./:;<=>?@[\\]^_`{|}~"],
	])("accepts %s", (_label, secret) => {
		expect(CredentialSecretSchema.parse(secret)).toBe(secret);
	});

	it.each([
		["7 characters", "1234567"],
		["4,097 characters", "s".repeat(4097)],
		["an empty secret", ""],
		["a line break at the end, as a paste leaves it", `${SECRET}\n`],
		["a line break inside", "first-line\nsecond-line"],
		["a tab", "sk_live\t0123456789"],
		["a NUL character", "sk_live\u00000123456789"],
		["a space in front", ` ${SECRET}`],
		["a space at the end", `${SECRET} `],
		["a character outside ASCII", "sk_live_clé_0123456789"],
		["a number", 12345678],
		["null", null],
	])("refuses %s", (_label, secret) => {
		expect(CredentialSecretSchema.safeParse(secret).success).toBe(false);
	});

	it("never repeats the secret in what it reports", () => {
		for (const secret of [`${SECRET}\n`, ` ${SECRET}`, `${SECRET}é`, SECRET.repeat(400)]) {
			const reported = issues(CredentialSecretSchema, secret);

			expect(reported.length).toBeGreaterThan(0);
			expect(JSON.stringify(reported)).not.toContain(SECRET);
		}
	});
});

describe("CreateCredentialRequestSchema", () => {
	const body = { name: "stripe_live", allowedHosts: ["api.stripe.com"], secret: SECRET };

	it("takes a name, the hosts, and the secret", () => {
		expect(CreateCredentialRequestSchema.parse(body)).toEqual(body);
		expect(CreateCredentialRequestSchema.safeParse({ ...body, allowedHosts: Array.from({ length: 20 }, (_host, n) => `h${n}.example.com`) }).success).toBe(true);
	});

	it.each([
		["no name", { ...body, name: undefined }, "name"],
		["no hosts", { ...body, allowedHosts: undefined }, "allowedHosts"],
		["an empty list of hosts", { ...body, allowedHosts: [] }, "allowedHosts"],
		["21 hosts", { ...body, allowedHosts: Array.from({ length: 21 }, (_host, n) => `h${n}.example.com`) }, "allowedHosts"],
		["a host that is not text", { ...body, allowedHosts: ["api.stripe.com", 443] }, "allowedHosts.1"],
		["an empty host", { ...body, allowedHosts: [""] }, "allowedHosts.0"],
		["a host of 300 characters", { ...body, allowedHosts: ["h".repeat(300)] }, "allowedHosts.0"],
		["hosts as one text", { ...body, allowedHosts: "api.stripe.com" }, "allowedHosts"],
		["no secret", { ...body, secret: undefined }, "secret"],
		["a short secret", { ...body, secret: "1234567" }, "secret"],
		["a key the route does not know", { ...body, kind: "apiKey" }, ""],
	])("refuses %s", (_label, value, path) => {
		expect(issuePaths(CreateCredentialRequestSchema, value)).toEqual([path]);
	});
});

describe("UpdateCredentialRequestSchema", () => {
	it("takes the secret, or the hosts with the secret", () => {
		expect(UpdateCredentialRequestSchema.parse({ secret: SECRET })).toEqual({ secret: SECRET });
		expect(UpdateCredentialRequestSchema.parse({ secret: SECRET, allowedHosts: ["api.stripe.com:8443"] })).toEqual({ secret: SECRET, allowedHosts: ["api.stripe.com:8443"] });
	});

	// The hosts are sealed in with the secret (decision C8): the API cannot open what it stored, so it cannot seal it again.
	it("refuses the hosts alone, and says that the secret is needed again", () => {
		const reported = issues(UpdateCredentialRequestSchema, { allowedHosts: ["api.stripe.com"] });

		expect(reported.map((issue) => issue.path.join("."))).toEqual(["secret"]);
		expect(reported[0].message).toMatch(/secret/i);
		expect(reported[0].message).toMatch(/hosts/);
	});

	it("refuses a name: it does not change (decision C9)", () => {
		const reported = issues(UpdateCredentialRequestSchema, { secret: SECRET, name: "renamed" });

		expect(reported.map((issue) => issue.path.join("."))).toEqual(["name"]);
		expect(reported[0].message).toMatch(/cannot be changed/);
	});

	it.each([
		["nothing", {}, "secret"],
		["an empty list of hosts", { secret: SECRET, allowedHosts: [] }, "allowedHosts"],
		["a short secret", { secret: "1234567" }, "secret"],
		["a kind", { secret: SECRET, kind: "apiKey" }, ""],
	])("refuses %s", (_label, value, path) => {
		expect(issuePaths(UpdateCredentialRequestSchema, value)).toEqual([path]);
	});
});

describe("response schemas", () => {
	const at = "2026-12-15T10:00:00.000Z";
	const credential = { id: CREDENTIAL_ID, name: "stripe_live", kind: "apiKey", allowedHosts: ["api.stripe.com", "files.stripe.com:8443"], createdAt: at, updatedAt: at };

	it("CredentialMetadataSchema describes a credential by its name, kind, hosts, and dates", () => {
		expect(CredentialMetadataSchema.strict().safeParse(credential).success).toBe(true);
		expect(CredentialMetadataSchema.safeParse({ ...credential, kind: "oauth2" }).success).toBe(false);
		expect(CredentialMetadataSchema.safeParse({ ...credential, updatedAt: "today" }).success).toBe(false);
	});

	it("CredentialMetadataSchema has no place for a secret, sealed or not", () => {
		expect(Object.keys(CredentialMetadataSchema.shape).sort()).toEqual(["allowedHosts", "createdAt", "id", "kind", "name", "updatedAt"]);
		expect(CredentialMetadataSchema.strict().safeParse({ ...credential, secret: SECRET }).success).toBe(false);
	});

	it("CredentialListResponseSchema describes the list, which is not paged", () => {
		expect(CredentialListResponseSchema.strict().safeParse({ credentials: [credential] }).success).toBe(true);
		expect(CredentialListResponseSchema.strict().safeParse({ credentials: [] }).success).toBe(true);
		expect(CredentialListResponseSchema.safeParse({}).success).toBe(false);
	});
});
