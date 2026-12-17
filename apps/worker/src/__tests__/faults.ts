import type { Pool, PoolClient } from "pg";
import type { WorkerStore } from "../worker.js";

// The seams of decision F35: a pool whose connections can be cut, and a store
// that fails at a named point. Both stand in for the real thing in a test and
// hand everything else through to it.

/** The error a client sees when the connection to PostgreSQL goes away under it. */
export const severed = (): Error & { code: string } => Object.assign(new Error("Connection terminated unexpectedly"), { code: "ECONNRESET" });

export interface CuttablePool {
	/** What a test hands to a DatabaseClient in place of the pool it wraps. */
	pool: Pool;
	/** From now on every statement fails as if the connection had died, the ones on connections already taken included. */
	cut(): void;
	/** Statements go through again. A connection that was taken while cut is given back clean. */
	restore(): void;
	readonly isCut: boolean;
}

/**
 * A pool that sends everything to `real` until it is cut. While cut, every
 * statement rejects as the driver does when the server goes away; a
 * connection given back meanwhile is rolled back first, so that the real
 * connection returns to the pool without an open transaction.
 */
export function cuttablePool(real: Pool): CuttablePool {
	let cut = false;

	const wrap = (client: PoolClient): PoolClient =>
		new Proxy(client, {
			get(target, property, receiver) {
				if (property === "query") {
					return (...args: unknown[]) => (cut ? Promise.reject(severed()) : (target.query as (...a: unknown[]) => Promise<unknown>)(...args));
				}
				if (property === "release") {
					return (error?: Error | boolean) => {
						// A transaction that was cut in the middle is still open on the real connection.
						void target
							.query("ROLLBACK")
							.catch(() => undefined)
							.then(() => target.release(error));
					};
				}
				const value = Reflect.get(target, property, receiver);
				return typeof value === "function" ? value.bind(target) : value;
			},
		});

	const pool = {
		async connect(): Promise<PoolClient> {
			if (cut) throw severed();
			return wrap(await real.connect());
		},
		query(...args: unknown[]): Promise<unknown> {
			return cut ? Promise.reject(severed()) : (real.query as (...a: unknown[]) => Promise<unknown>)(...args);
		},
		// The real pool is the test's to end.
		end: async () => undefined,
	} as unknown as Pool;

	return {
		pool,
		cut: () => {
			cut = true;
		},
		restore: () => {
			cut = false;
		},
		get isCut() {
			return cut;
		},
	};
}

export interface FailurePoint<K extends keyof WorkerStore> {
	/** Which call of the method fails: the ones this answers true for. */
	when: (...args: Parameters<WorkerStore[K]>) => boolean;
	/** How often it failed so far. */
	failures: number;
}

/**
 * The store with one method that fails, as if the connection had died at that
 * moment, whenever `when` says so; every other call goes through. The point
 * is named by the method: `completeStep` is "after the node returned and
 * before its result is stored".
 */
export function storeFailingAt<K extends keyof WorkerStore>(store: WorkerStore, method: K, when: FailurePoint<K>["when"]): { store: WorkerStore; point: FailurePoint<K> } {
	const point: FailurePoint<K> = { when, failures: 0 };
	const failing = new Proxy(store, {
		get(target, property, receiver) {
			if (property === method) {
				return (...args: Parameters<WorkerStore[K]>) => {
					if (point.when(...args)) {
						point.failures++;
						return Promise.reject(severed());
					}
					return (target[method] as (...a: unknown[]) => Promise<unknown>).apply(target, args);
				};
			}
			const value = Reflect.get(target, property, receiver);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
	return { store: failing, point };
}
