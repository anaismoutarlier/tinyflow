import type { Pool, PoolClient } from "pg";

/** One statement, as it was handed to a connection. */
export interface SentStatement {
	/** The connection it went over, numbered from 1 in the order the connections were first seen. */
	connection: number;
	text: string;
	params: unknown[];
	/**
	 * What `tinyflow.user_id` was on that connection at the moment the statement
	 * was sent, asked of the server. undefined inside a transaction that has
	 * failed, where the server answers nothing until the rollback.
	 */
	user: string | null | undefined;
}

/** One connection going back to the pool. */
export interface ReturnedConnection {
	connection: number;
	/** What `tinyflow.user_id` was on it then. The next one to get the connection starts with this. */
	user: string | null | undefined;
}

export interface RecordingPool {
	/** What a test hands to a DatabaseClient in place of the pool it records. */
	pool: Pool;
	/** Every statement, in the order it was sent. */
	sent: SentStatement[];
	/** Every connection that was taken from the pool and given back, in the order it came back. */
	returned: ReturnedConnection[];
	/** Forgets what was recorded so far. */
	clear(): void;
	/** Waits until every connection that was given back is recorded. `release` does not wait for it. */
	settled(): Promise<void>;
}

/**
 * A pool that sends everything to `real` and keeps a record of it: which
 * statement went over which connection, and what the user setting was on that
 * connection each time. The setting is read from the server just before the
 * statement, on the same connection; that question is not part of the record.
 *
 * A statement sent to the pool itself takes a connection for that one
 * statement, as `pg` does, and shows as one connection taken and given back.
 */
export function recordingPool(real: Pool): RecordingPool {
	const sent: SentStatement[] = [];
	const returned: ReturnedConnection[] = [];
	const numbers = new WeakMap<PoolClient, number>();
	let connections = 0;
	let pending: Array<Promise<void>> = [];

	const statedUser = async (client: PoolClient): Promise<string | null | undefined> => {
		try {
			const result = await client.query<{ stated: string | null }>("SELECT current_setting('tinyflow.user_id', true) AS stated");
			return result.rows[0].stated;
		} catch {
			return undefined;
		}
	};

	const connect = async (): Promise<PoolClient> => {
		const client = await real.connect();
		// The pool hands out the same object for the same connection.
		const connection = numbers.get(client) ?? ++connections;
		numbers.set(client, connection);

		const recorded = {
			async query(text: unknown, params: unknown[] = []) {
				if (typeof text !== "string") throw new Error("The recording pool takes a statement as text");
				sent.push({ connection, text, params, user: await statedUser(client) });
				return client.query(text, params);
			},
			release(error?: Error | boolean) {
				pending.push(
					statedUser(client).then((user) => {
						returned.push({ connection, user });
						client.release(error);
					}),
				);
			},
		};
		return recorded as unknown as PoolClient;
	};

	const pool = {
		connect,
		async query(text: unknown, params?: unknown[]) {
			const client = await connect();
			try {
				return await client.query(text as string, params);
			} finally {
				client.release();
			}
		},
	};

	return {
		pool: pool as unknown as Pool,
		sent,
		returned,
		clear() {
			sent.length = 0;
			returned.length = 0;
		},
		async settled() {
			const waiting = pending;
			pending = [];
			await Promise.all(waiting);
		},
	};
}
