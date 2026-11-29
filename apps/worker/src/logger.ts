import type { LogLevel, NodeLogger } from "@tinyflow/schemas";

export type WriteLine = (line: string) => void;

/** Something the worker itself reports: lifecycle, lost jobs, storage errors. */
export interface WorkerLogEntry {
	level: LogLevel;
	message: string;
	[field: string]: unknown;
}

export type WorkerLog = (entry: WorkerLogEntry) => void;

const writeStdout: WriteLine = (line) => {
	process.stdout.write(`${line}\n`);
};

/**
 * The sink for what nodes log (decision D6): one JSON object per line on
 * stdout, where the container runtime collects it.
 *
 * JSON encoding escapes line breaks, so a record can never forge a second
 * log line. Redaction and size limits are the node's job (the log node
 * applies them); the sink writes what it is given.
 */
export function createNodeLogger(write: WriteLine = writeStdout): NodeLogger {
	return {
		log(record) {
			emit(write, "node", record.level, record.message, { ...record });
		},
	};
}

/** The sink for the worker's own messages. Same format, `source: "worker"`. */
export function createWorkerLog(write: WriteLine = writeStdout): WorkerLog {
	return (entry) => emit(write, "worker", entry.level, entry.message, entry);
}

// Never throws: a step must not fail, and the worker loop must not die,
// because a log line could not be written.
function emit(write: WriteLine, source: "node" | "worker", level: LogLevel, message: string, fields: Record<string, unknown>): void {
	const head = { time: new Date().toISOString(), source };

	try {
		let line: string;
		try {
			line = JSON.stringify({ ...head, ...fields });
		} catch {
			// The data cannot be serialized (a BigInt, a cycle). Keep what identifies the entry.
			const { runId, nodeId, attempt } = fields;
			line = JSON.stringify({ ...head, level, message: String(message), runId, nodeId, attempt, data: "[unserializable]" });
		}
		write(line);
	} catch {
		// Nowhere left to report it.
	}
}
