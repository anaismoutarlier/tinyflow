import { Pool } from "pg";
import { DatabaseClient, checkRole, resolveConnectionString } from "@tinyflow/database";
import { NodeRegistry } from "@tinyflow/engine";
import { registerBuiltinNodes } from "@tinyflow/nodes";
import { maxAbandonedAttemptsFrom, runLifetimeMsFrom } from "./config.js";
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
let settings: Pick<WorkerOptions, "maxAbandonedAttempts" | "runLifetimeMs">;
try {
	settings = { maxAbandonedAttempts: maxAbandonedAttemptsFrom(process.env), runLifetimeMs: runLifetimeMsFrom(process.env) };
} catch (error) {
	log({ level: "error", message: error instanceof Error ? error.message : String(error) });
	process.exit(1);
}

const pool = new Pool({ connectionString });
const db = new DatabaseClient(pool);
const worker = new WorkflowWorker({
	store: db,
	registry: registerBuiltinNodes(new NodeRegistry()),
	logger: createNodeLogger(),
	log,
	...settings,
});

let shuttingDown = false;

// The worker finishes the step in flight before the pool is closed, so a
// normal shutdown leaves no job behind to wait out its lease.
async function shutdown(signal: string): Promise<void> {
	if (shuttingDown) return;
	shuttingDown = true;

	log({ level: "info", message: `${signal} received; stopping after the step in flight`, workerId: worker.workerId });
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
