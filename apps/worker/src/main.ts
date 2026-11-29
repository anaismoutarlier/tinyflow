import { Pool } from "pg";
import { DatabaseClient } from "@tinyflow/database";
import { NodeRegistry } from "@tinyflow/engine";
import { registerBuiltinNodes } from "@tinyflow/nodes";
import { createNodeLogger, createWorkerLog } from "./logger.js";
import { WorkflowWorker } from "./worker.js";

// Entry point of the worker process. Everything worth testing lives in
// worker.ts; this file only wires the real database, the built-in nodes and
// the stdout log sinks together and handles shutdown.

const log = createWorkerLog();

const connectionString = process.env.DATABASE_URL;
if (!connectionString) {
	log({ level: "error", message: "DATABASE_URL is not set. Copy .env.example to .env or run the setup wizard first." });
	process.exit(1);
}

const db = new DatabaseClient(new Pool({ connectionString }));
const worker = new WorkflowWorker({
	store: db,
	registry: registerBuiltinNodes(new NodeRegistry()),
	logger: createNodeLogger(),
	log,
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

void worker.start();
