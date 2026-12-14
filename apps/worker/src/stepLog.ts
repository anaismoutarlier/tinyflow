import type { StepLogInput } from "@tinyflow/database";
import { LIMITS, redactText, sanitizeForLog, stripControlChars } from "@tinyflow/engine";
import { LogLevelSchema, type LogLevel, type NodeLogger } from "@tinyflow/schemas";

/** How many records of its node one attempt of a step keeps in its log (decision F22). */
export const MAX_NODE_RECORDS_PER_ATTEMPT = 100;

/**
 * The longest message a record keeps: twice what the Log node cuts a message
 * to, so that a message it cut passes with its marker, unchanged.
 */
const MAX_MESSAGE_LENGTH = 2 * LIMITS.logStringLength;

/** What the database is asked to store: the records of one batch, oldest first. */
export type WriteStepLogs = (records: StepLogInput[]) => Promise<void>;

/** A batch that could not be written. */
export interface StepLogProblem {
	error: unknown;
	/** How many records the batch had. */
	records: number;
	/** Whether they are kept for the next batch. If not, they are lost. */
	kept: boolean;
}

/** A record that waits for its batch, with the time it was made on this machine's clock. */
type Pending = Omit<StepLogInput, "ageMs"> & { at: number };

/**
 * The log of one attempt of a step (decisions F15 and F22): it collects what
 * the node of the attempt logs and what the worker says about the attempt,
 * and writes the records in batches, in the order they were made.
 *
 * Nothing here fails the step. A record is sanitized when it is taken, and
 * taking one never throws; `flush` and `close` never reject. A batch that
 * could not be written is reported and waits for the next write; what is
 * left when the log is closed and cannot be written is reported and lost.
 *
 * Every record is sanitized here, whoever made it: the Log node sanitizes
 * what it logs, another node may not. What the Log node hands over passes
 * unchanged, except for half a surrogate pair, which the database refuses.
 */
export class StepLog {
	/** What the node of the attempt logs through. */
	readonly logger: NodeLogger = {
		log: (record) => this.take("node", record.level, record.message, record.data),
	};

	private readonly write: WriteStepLogs;
	private readonly report: (problem: StepLogProblem) => void;

	private pending: Pending[] = [];
	/** How many records the node has logged, up to one more than are kept. */
	private nodeRecords = 0;
	private closed = false;
	/** The write that was asked for last: the next one starts when it has ended. */
	private last: Promise<void> = Promise.resolve();

	/**
	 * @param write Stores a batch. May reject, and may throw.
	 * @param report Is told of a batch that could not be written.
	 */
	constructor(write: WriteStepLogs, report: (problem: StepLogProblem) => void) {
		this.write = write;
		this.report = report;
	}

	/** Adds a record of the worker's own. These are not counted against the limit of the node's records. */
	note(level: LogLevel, message: string, data?: unknown): void {
		this.take("worker", level, message, data);
	}

	/**
	 * Writes what was collected since the last write, as one batch. Writes are
	 * made one at a time, so the records reach the database in their order.
	 */
	flush(): Promise<void> {
		this.last = this.last.then(() => this.writePending(true));
		return this.last;
	}

	/**
	 * Ends the log: writes what is left, and takes no record from now on. A
	 * node that goes on after its attempt has ended logs for stdout only.
	 */
	close(): Promise<void> {
		this.closed = true;
		this.last = this.last.then(() => this.writePending(false));
		return this.last;
	}

	private take(source: StepLogInput["source"], level: unknown, message: unknown, data: unknown): void {
		if (this.closed) return;

		try {
			if (source === "node") {
				// The rest was cut, and the log has said so.
				if (this.nodeRecords > MAX_NODE_RECORDS_PER_ATTEMPT) return;

				this.nodeRecords++;
				if (this.nodeRecords > MAX_NODE_RECORDS_PER_ATTEMPT) {
					this.pending.push({
						source: "worker",
						level: "warn",
						message: `The node logged more than ${MAX_NODE_RECORDS_PER_ATTEMPT} records in this attempt; the rest is not stored`,
						data: null,
						at: Date.now(),
					});
					return;
				}
			}

			this.pending.push({ source, level: toLevel(level), message: cleanMessage(message), data: cleanData(data), at: Date.now() });
		} catch {
			// A record that cannot be taken is not worth the step.
		}
	}

	private async writePending(keep: boolean): Promise<void> {
		if (this.pending.length === 0) return;

		// Taken now, not when the write was asked for: what was logged while the write before this one was under way is part of this batch.
		const batch = this.pending;
		this.pending = [];

		try {
			// An age and not a time: the database dates the record on its own clock, whatever this machine's clock says.
			const now = Date.now();
			await this.write(batch.map(({ at, ...record }) => ({ ...record, ageMs: Math.max(0, now - at) })));
		} catch (error) {
			// In front of what was logged since, so that the order holds.
			if (keep) this.pending = [...batch, ...this.pending];
			try {
				this.report({ error, records: batch.length, kept: keep });
			} catch {
				// Nowhere left to report it.
			}
		}
	}
}

function toLevel(level: unknown): LogLevel {
	const parsed = LogLevelSchema.safeParse(level);
	return parsed.success ? parsed.data : "info";
}

// The two halves of a character outside the Basic Multilingual Plane, one without the other.
const HALF_A_PAIR = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;

/** U+FFFD, the character that stands for text that could not be read. */
const REPLACEMENT_CHARACTER = String.fromCharCode(0xfffd);

/**
 * Replaces half a surrogate pair with the replacement character. PostgreSQL
 * refuses such text in JSON, and with it the whole batch. A node can log one,
 * and a cut can leave one behind: text is cut by length, not by character.
 */
function wellFormed(text: string): string {
	return text.replace(HALF_A_PAIR, REPLACEMENT_CHARACTER);
}

/** The same for every string and every key of a JSON value. */
function wellFormedJson(value: unknown): unknown {
	if (typeof value === "string") return wellFormed(value);
	if (typeof value !== "object" || value === null) return value;
	if (Array.isArray(value)) return value.map(wellFormedJson);

	// `fromEntries` defines each key, so a key named `__proto__` stays a key.
	return Object.fromEntries(Object.entries(value).map(([key, child]) => [wellFormed(key), wellFormedJson(child)]));
}

/**
 * The data of a record as it is stored: secrets redacted, control characters
 * escaped, at most 16 KB. A string is cut only at that size, not at the 1000
 * characters of the Log node, so that what the Log node cut passes unchanged.
 */
function cleanData(data: unknown): unknown {
	if (data === null || data === undefined) return null;

	try {
		return wellFormedJson(sanitizeForLog(data, { maxStringLength: LIMITS.logEntryBytes }));
	} catch {
		// Reading it threw: a getter, a proxy.
		return "[unserializable]";
	}
}

/** The message of a record as it is stored: secrets redacted, control characters escaped, cut where it is too long. */
function cleanMessage(message: unknown): string {
	let text: string;
	try {
		text = typeof message === "string" ? message : String(message);
	} catch {
		text = "[unreadable message]";
	}

	// Cap the work the patterns of the redaction can be made to do.
	const head = text.slice(0, 2 * MAX_MESSAGE_LENGTH);
	const cleaned = stripControlChars(redactText(head));

	const cut = Math.max(0, cleaned.length - MAX_MESSAGE_LENGTH) + (text.length - head.length);
	return wellFormed(cut > 0 ? `${cleaned.slice(0, MAX_MESSAGE_LENGTH)}…[truncated ${cut} chars]` : cleaned);
}
