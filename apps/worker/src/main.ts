import { Pool } from "pg";
import { DatabaseClient, checkRole, resolveConnectionString } from "@tinyflow/database";
import { NodeRegistry } from "@tinyflow/engine";
import { registerBuiltinNodes } from "@tinyflow/nodes";
import { allowedPrivateHostsFrom, attemptTimeoutMsFrom, concurrencyFrom, credentialsKeyFrom, maxAbandonedAttemptsFrom, runLifetimeMsFrom, shutdownGraceMsFrom } from "./config.js";
import { createNodeLogger, createWorkerLog } from "./logger.js";
import { WorkflowWorker, type WorkerOptions } from "./worker.js";

// Entry point of the worker process. Everything worth testing lives in
// worker.ts and config.ts; this file only wires the real database, the
// built-in nodes and the stdout log sinks together and handles shutdown.

const log = createWorkerLog();

// The worker's own role (tinyflow_worker) when the setup wizard has given it a
// password; the role of DATABASE_URL otherwise, which is warned about below.
const connectionString = resolveConnectionString(process.env, "WORKER_DATABASE_URL");
if (!connectionString) {
	log({ level: "error", message: "WORKER_DATABASE_URL is not set, and neither is DATABASE_URL. Copy .env.example to .env or run the setup wizard first." });
	process.exit(1);
}

// A setting that cannot be read stops the worker here, before it takes a job.
let settings: Pick<WorkerOptions, "concurrency" | "attemptTimeoutMs" | "shutdownGraceMs" | "maxAbandonedAttempts" | "runLifetimeMs" | "credentialsKey">;
let allowedPrivateHosts: string[];
try {
	settings = {
		concurrency: concurrencyFrom(process.env),
		attemptTimeoutMs: attemptTimeoutMsFrom(process.env),
		shutdownGraceMs: shutdownGraceMsFrom(process.env),
		maxAbandonedAttempts: maxAbandonedAttemptsFrom(process.env),
		runLifetimeMs: runLifetimeMsFrom(process.env),
		// The private half of the pair for credentials (decision F26). Only this process holds it, and only in memory.
		credentialsKey: credentialsKeyFrom(process.env),
	};
	allowedPrivateHosts = allowedPrivateHostsFrom(process.env);
} catch (error) {
	log({ level: "error", message: error instanceof Error ? error.message : String(error) });
	process.exit(1);
}

const pool = new Pool({ connectionString });
const db = new DatabaseClient(pool);
const worker = new WorkflowWorker({
	store: db,
	// The HTTP Request node reads no environment: the exceptions to its address rules are handed to it here (decision F7).
	registry: registerBuiltinNodes(new NodeRegistry(), { allowedPrivateHosts }),
	logger: createNodeLogger(),
	log,
	...settings,
});

// Said at every start: a step that names a credential fails until the key is given.
if (settings.credentialsKey === null) {
	log({ level: "warn", message: "CREDENTIALS_PRIVATE_KEY is not set: a step that names a credential fails with CREDENTIALS_NOT_CONFIGURED. Run the setup wizard's keygen to make a pair.", workerId: worker.workerId });
}

// Said at every start: with an exception, a workflow can reach a system that is not meant for the people who write workflows.
if (allowedPrivateHosts.length > 0) {
	log({
		level: "warn",
		message: `HTTP_ALLOWED_PRIVATE_HOSTS is set: the HTTP Request node may call ${allowedPrivateHosts.join(", ")}, whatever address that is. Every workflow can.`,
		workerId: worker.workerId,
	});
}

let shuttingDown = false;

// The worker claims nothing new and gives the jobs in hand a set time to end
// before the pool is closed. A job that takes longer is let go: its lease
// runs out and another worker takes the step. The process then exits, also
// when a node of such a job ignored its signal and is still running.
async function shutdown(signal: string): Promise<void> {
	if (shuttingDown) return;
	shuttingDown = true;

	log({ level: "info", message: `${signal} received; stopping once the jobs in hand have ended or their time is over`, workerId: worker.workerId });
	await worker.stop();
	await db.close();
	process.exit(0);
}

process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));

// Asked once: a role that can do more than the worker needs, or that is shown no row of a table it works on, is reported, not refused.
checkRole(pool)
	.then((warnings) => warnings.forEach((message) => log({ level: "warn", message, workerId: worker.workerId })))
	.catch((error) =>
		log({ level: "warn", message: `Could not check the database role: ${error instanceof Error ? error.message : String(error)}`, workerId: worker.workerId }),
	);

void worker.start();
