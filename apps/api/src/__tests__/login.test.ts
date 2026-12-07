import { describe, it, expect, beforeAll, beforeEach, afterAll } from "vitest";
import request from "supertest";
import type { Express } from "express";
import { LoginLimiter, SessionStore, hashPassword, type LoginLimiterOptions } from "@tinyflow/auth";
import { createTestDatabase, type TestDatabase } from "@tinyflow/database/testing";
import { NodeRegistry } from "@tinyflow/engine";
import { registerBuiltinNodes } from "@tinyflow/nodes";
import { createApp } from "../main.js";

// Needs a real PostgreSQL. Skipped unless TEST_DATABASE_URL points at a
// disposable server (see @tinyflow/database/testing).
const url = process.env.TEST_DATABASE_URL;

const PASSWORD = "correct-password";
const A = "203.0.113.7";
const B = "198.51.100.23";

/**
 * Login with everything real: the session store and the limiter of
 * @tinyflow/auth on a PostgreSQL, connected as the API's role, so that a
 * missing grant fails here and not in production.
 *
 * The app trusts one proxy, and the tests name the address of the client in
 * X-Forwarded-For the way a proxy would.
 */
describe.skipIf(!url)("login on a real database, as the API's role", () => {
	let t: TestDatabase;
	let adminId: string;

	beforeAll(async () => {
		t = await createTestDatabase(url as string);
		const admin = await t.pool.query<{ id: string }>("INSERT INTO users (username, password_hash) VALUES ('admin', $1) RETURNING id", [await hashPassword(PASSWORD)]);
		adminId = admin.rows[0].id;
	});

	beforeEach(async () => {
		await t.pool.query("DELETE FROM login_failures");
		await t.pool.query("DELETE FROM sessions");
	});

	afterAll(async () => {
		await t?.destroy();
	});

	const makeApp = (limits: LoginLimiterOptions = {}, options: { trustProxy?: number } = { trustProxy: 1 }): Express =>
		createApp({
			db: t.api.pool,
			store: t.api.db,
			sessions: new SessionStore(t.api.pool),
			registry: registerBuiltinNodes(new NodeRegistry()),
			loginLimiter: new LoginLimiter(t.api.pool, limits),
			secureCookies: false,
			...options,
		});

	const login = (app: Express, address: string, password: string, username = "admin") =>
		request(app).post("/auth/login").set("X-Forwarded-For", address).send({ username, password });

	/** Failures as the limiter would have recorded them, the given number of seconds ago. */
	const seedFailures = async (address: string, secondsAgo: number[]) => {
		for (const seconds of secondsAgo) {
			await t.pool.query("INSERT INTO login_failures (address, failed_at) VALUES ($1, now() - make_interval(secs => $2))", [address, seconds]);
		}
	};
	const failures = async (address?: string): Promise<number> =>
		(await t.pool.query(`SELECT count(*)::int AS n FROM login_failures ${address ? "WHERE address = $1" : ""}`, address ? [address] : [])).rows[0].n;
	const sessions = async (): Promise<number> => (await t.pool.query("SELECT count(*)::int AS n FROM sessions")).rows[0].n;

	describe("a session", () => {
		it("is created by a login, known to /auth/me and /api, and gone after a logout", async () => {
			const app = makeApp();

			const res = await login(app, A, PASSWORD);
			expect(res.status).toBe(200);
			expect(res.body).toEqual({ userId: adminId });
			const cookie = res.headers["set-cookie"][0];
			expect(await sessions()).toBe(1);

			const me = await request(app).get("/auth/me").set("Cookie", cookie);
			expect(me.status).toBe(200);
			expect(me.body).toEqual({ userId: adminId });
			expect((await request(app).get("/api/node-types").set("Cookie", cookie)).status).toBe(200);
			expect((await request(app).get("/api/workflows").set("Cookie", cookie)).status).toBe(200);

			expect((await request(app).post("/auth/logout").set("Cookie", cookie)).status).toBe(200);
			expect(await sessions()).toBe(0);
			expect((await request(app).get("/auth/me").set("Cookie", cookie)).status).toBe(401);
		});

		it("is not created by a wrong password or for an unknown user", async () => {
			const app = makeApp();

			expect((await login(app, A, "nope")).status).toBe(401);
			expect((await login(app, A, PASSWORD, "ghost")).status).toBe(401);
			expect(await sessions()).toBe(0);
		});

		it("is found by its token and by nothing else", async () => {
			const store = new SessionStore(t.api.pool);
			const { token } = await store.create(adminId);
			const stored = (await t.pool.query<{ id: string; token_hash: string }>("SELECT id, token_hash FROM sessions")).rows[0];

			expect(stored.token_hash).not.toBe(token);
			expect(await store.validate(token)).toBe(adminId);

			// Not by what the database holds of it, not by a part of it, not by its user.
			for (const guess of [stored.token_hash, stored.id, token.slice(0, 63), `${token}0`, token.toUpperCase(), adminId, "admin", "%", ""]) {
				expect(await store.validate(guess), guess).toBeNull();
			}
		});

		it("is not found once it has expired, and is left for the cleanup", async () => {
			const app = makeApp();
			const cookie = (await login(app, A, PASSWORD)).headers["set-cookie"][0];
			expect((await request(app).get("/auth/me").set("Cookie", cookie)).status).toBe(200);

			await t.pool.query("UPDATE sessions SET expires_at = now() - interval '1 second'");

			expect((await request(app).get("/auth/me").set("Cookie", cookie)).status).toBe(401);
			expect((await request(app).get("/api/workflows").set("Cookie", cookie)).status).toBe(401);
			expect(await sessions()).toBe(1);
		});

		it("is ended alone: the other sessions of the user stay", async () => {
			const store = new SessionStore(t.api.pool);
			const first = await store.create(adminId);
			const second = await store.create(adminId);

			await store.destroy(first.token);
			await store.destroy("a-token-nobody-has");

			expect(await store.validate(first.token)).toBeNull();
			expect(await store.validate(second.token)).toBe(adminId);
			expect(await sessions()).toBe(1);
		});
	});

	describe("the limit on failed logins", () => {
		it("counts a wrong password and an unknown user alike", async () => {
			const app = makeApp({ maxFailures: 5 });

			await login(app, A, "nope");
			await login(app, A, "nope", "ghost");

			expect(await failures(A)).toBe(2);
		});

		it("allows ten failures in fifteen minutes and refuses the eleventh login, when nothing else is configured", async () => {
			const app = makeApp();
			await seedFailures(A, [600, 500, 400, 300, 200, 100, 50, 20, 10]);

			expect((await login(app, A, "nope")).status).toBe(401);
			const res = await login(app, A, "nope");

			expect(res.status).toBe(429);
			expect(res.body).toEqual({ error: "Too many failed logins from this address. Try again later.", code: "RATE_LIMITED" });
			// The oldest failure is ten minutes old and leaves the window in five.
			const retryAfter = Number(res.headers["retry-after"]);
			expect(retryAfter).toBeGreaterThan(290);
			expect(retryAfter).toBeLessThanOrEqual(300);
		});

		it("refuses the right password as well, and does not count what it refuses", async () => {
			const app = makeApp({ maxFailures: 3 });
			for (let i = 0; i < 3; i++) expect((await login(app, A, "nope")).status).toBe(401);

			const right = await login(app, A, PASSWORD);
			expect(right.status).toBe(429);
			expect(right.headers["set-cookie"]).toBeUndefined();
			expect((await login(app, A, "nope")).status).toBe(429);

			expect(await failures(A)).toBe(3);
			expect(await sessions()).toBe(0);
		});

		it("lets logins that arrive together pass only up to the limit", async () => {
			const app = makeApp({ maxFailures: 3 });

			const answers = await Promise.all(Array.from({ length: 8 }, () => login(app, A, "nope")));

			expect(answers.map((res) => res.status).sort()).toEqual([401, 401, 401, 429, 429, 429, 429, 429]);
			expect(await failures(A)).toBe(3);
		});

		it("says how long to wait, and lets the next login through once the oldest failure has left the window", async () => {
			const app = makeApp({ maxFailures: 3, windowSeconds: 60 });
			await seedFailures(A, [58, 30, 10]);

			const blocked = await login(app, A, PASSWORD);
			expect(blocked.status).toBe(429);
			expect(Number(blocked.headers["retry-after"])).toBeGreaterThanOrEqual(1);
			expect(Number(blocked.headers["retry-after"])).toBeLessThanOrEqual(2);

			// Two seconds later, without the wait: every failure is moved back in time.
			await t.pool.query("UPDATE login_failures SET failed_at = failed_at - interval '2 seconds'");

			expect((await login(app, A, "nope")).status).toBe(401);
			// The one that left is gone, the new one is counted: at the limit again.
			expect(await failures(A)).toBe(3);
			expect((await login(app, A, PASSWORD)).status).toBe(429);
		});

		it("starts over after a login that was right", async () => {
			const app = makeApp({ maxFailures: 3 });
			await login(app, A, "nope");
			await login(app, A, "nope");

			expect((await login(app, A, PASSWORD)).status).toBe(200);
			expect(await failures(A)).toBe(0);

			for (let i = 0; i < 3; i++) expect((await login(app, A, "nope")).status).toBe(401);
			expect((await login(app, A, "nope")).status).toBe(429);
		});

		it("forgets the failures of every address once they are older than the window", async () => {
			const app = makeApp({ maxFailures: 3, windowSeconds: 60 });
			await seedFailures(B, [61, 120, 3600]);
			await seedFailures(B, [5]);

			await login(app, A, "nope");

			expect(await failures(B)).toBe(1);
			expect(await failures()).toBe(2);
		});
	});

	describe("the address", () => {
		it("is what is limited: the failures of one address do not keep the admin out from another", async () => {
			const app = makeApp({ maxFailures: 3 });
			await seedFailures(A, [30, 20, 10]);

			expect((await login(app, A, PASSWORD)).status).toBe(429);
			expect((await login(app, B, PASSWORD)).status).toBe(200);

			// The login from B forgot the failures of B only.
			expect(await failures(A)).toBe(3);
			expect((await login(app, A, PASSWORD)).status).toBe(429);
		});

		it("is not limited by wrong guesses at the admin's name from elsewhere", async () => {
			const app = makeApp({ maxFailures: 3 });
			for (let i = 0; i < 3; i++) expect((await login(app, A, `guess-${i}`)).status).toBe(401);
			expect((await login(app, A, "guess-3")).status).toBe(429);

			expect((await login(app, B, PASSWORD)).status).toBe(200);
		});

		it("cannot be changed by the client when no proxy is trusted", async () => {
			const app = makeApp({ maxFailures: 2 }, {});

			expect((await login(app, "192.0.2.1", "nope")).status).toBe(401);
			expect((await login(app, "192.0.2.2", "nope")).status).toBe(401);
			expect((await login(app, "192.0.2.3", "nope")).status).toBe(429);

			const addresses = await t.pool.query<{ address: string }>("SELECT DISTINCT address FROM login_failures");
			expect(addresses.rows).toHaveLength(1);
			expect(addresses.rows[0].address).toMatch(/127\.0\.0\.1|::1/);
		});
	});

	describe("the grants", () => {
		it("do not let the worker's role count logins", async () => {
			const limiter = new LoginLimiter(t.worker.pool);

			await expect(limiter.attempt(A)).rejects.toMatchObject({ code: "42501" });
			await expect(limiter.succeeded(A)).rejects.toMatchObject({ code: "42501" });
			expect(await failures()).toBe(0);
		});

		it("do not let the worker's role create, read, end, or clean up a session", async () => {
			const store = new SessionStore(t.worker.pool);
			const { token } = await new SessionStore(t.api.pool).create(adminId);

			await expect(store.create(adminId)).rejects.toMatchObject({ code: "42501" });
			await expect(store.validate(token)).rejects.toMatchObject({ code: "42501" });
			await expect(store.destroy(token)).rejects.toMatchObject({ code: "42501" });
			await expect(store.deleteExpired()).rejects.toMatchObject({ code: "42501" });
			expect(await sessions()).toBe(1);
		});

		it("let the API's role remove the sessions that have expired, and only those", async () => {
			const store = new SessionStore(t.api.pool);
			const live = await store.create(adminId);
			await t.pool.query(
				"INSERT INTO sessions (owner_id, user_id, token_hash, expires_at) VALUES ($1, $1, 'expired', now() - interval '1 second'), ($1, $1, 'expired-long-ago', now() - interval '30 days')",
				[adminId],
			);

			expect(await store.deleteExpired()).toBe(2);

			expect(await sessions()).toBe(1);
			expect(await store.validate(live.token)).toBe(adminId);
			expect(await store.deleteExpired()).toBe(0);
		});

		// Migration 007: the login and the session store work through functions,
		// and the role they run as can no longer read either table.
		it("do not let the API's role read users or sessions with a statement of its own", async () => {
			await new SessionStore(t.api.pool).create(adminId);

			await expect(t.api.pool.query("SELECT password_hash FROM users")).rejects.toMatchObject({ code: "42501" });
			await expect(t.api.pool.query("SELECT token_hash FROM sessions")).rejects.toMatchObject({ code: "42501" });
		});
	});
});
