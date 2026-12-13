import { z } from "zod";
import { ExpressionError, collectReferences, hasExpressions, parseTemplate, renderTemplate, type ExpressionScope } from "@tinyflow/expressions";
import { NodeConfigError, NodeInputError, type NodeDefinition } from "@tinyflow/schemas";
import { errorMessage, typeName } from "./shared.js";

const UNIT_MS = {
	seconds: 1000,
	minutes: 60 * 1000,
	hours: 60 * 60 * 1000,
	days: 24 * 60 * 60 * 1000,
} as const;

/** The shortest and the longest delay a duration can state: 1 second to 30 days (decision F21). */
export const MIN_DELAY_MS = UNIT_MS.seconds;
export const MAX_DELAY_MS = 30 * UNIT_MS.days;

const AMOUNT_FORM = "A delay is a whole number of seconds, minutes, hours, or days, 1 or more";
const TIME_FORM = "A time is a date and time in ISO 8601 form with a time zone, for example 2026-12-24T18:00:00Z or 2026-12-24T19:00:00+01:00";

const DurationSchema = z
	.object({
		// A whole number of the unit, so that the shortest delay is one second. Not an expression.
		amount: z
			.number({ errorMap: () => ({ message: AMOUNT_FORM }) })
			.int()
			.min(1),
		unit: z.enum(["seconds", "minutes", "hours", "days"]),
	})
	.strict();

type Duration = z.infer<typeof DurationSchema>;

const DelayConfigSchema = z
	.object({
		duration: DurationSchema.optional(),
		// A time, or a template that renders one: `{{ trigger.sendAt }}`.
		until: z.string({ errorMap: () => ({ message: TIME_FORM }) }).optional(),
	})
	.strict()
	.superRefine((config, ctx) => {
		if (config.duration === undefined && config.until === undefined) {
			ctx.addIssue({ code: z.ZodIssueCode.custom, message: "A delay needs a `duration` or an `until`" });
			return;
		}
		if (config.duration !== undefined && config.until !== undefined) {
			ctx.addIssue({ code: z.ZodIssueCode.custom, message: "A delay takes a `duration` or an `until`, not both" });
			return;
		}

		if (config.duration !== undefined && durationMs(config.duration) > MAX_DELAY_MS) {
			ctx.addIssue({ code: z.ZodIssueCode.custom, message: "A delay is at most 30 days", path: ["duration", "amount"] });
		}
		if (config.until !== undefined) {
			const problem = untilProblem(config.until);
			if (problem) {
				ctx.addIssue({ code: z.ZodIssueCode.custom, message: problem, path: ["until"] });
			}
		}
	});

export type DelayConfig = z.infer<typeof DelayConfigSchema>;

/**
 * Makes the run wait: for a duration, or until a time (decision F21).
 *
 * The node does not wait itself. It answers `wait`, with its input as the
 * output, and the step is parked in the database until the time has come;
 * a worker then finishes the step without calling the node again. Nothing is
 * held in memory, so a wait survives a restart of every worker.
 *
 * A duration is handed over as a delay and not as a time: the database adds
 * it to its own clock. A time in the past is handed over like any other, and
 * the database continues the step at once. A time has no bound of its own;
 * a wait that would end after the life of the run fails the step.
 */
export const delayNode: NodeDefinition<DelayConfig> = {
	kind: "delay",
	category: "control",
	configSchema: DelayConfigSchema,
	ports: {
		inputs: ["default"],
		outputs: ["default"],
	},
	references(config) {
		return collectReferences(config.until);
	},
	async execute(config, input, context) {
		if (config.duration !== undefined) {
			return { type: "wait", output: input, delayMs: durationMs(config.duration) };
		}
		if (config.until === undefined) {
			// The schema lets no such config through; the executor checks it before every run.
			throw new NodeConfigError("A delay needs a `duration` or an `until`");
		}
		return { type: "wait", output: input, resumeAt: resolveTime(config.until, context.scope) };
	},
};

function durationMs(duration: Duration): number {
	return duration.amount * UNIT_MS[duration.unit];
}

function resolveTime(until: string, scope: ExpressionScope): Date {
	const value = renderTemplate(until, scope);
	if (typeof value !== "string") {
		// The type only: the value itself may be sensitive, and this message is persisted.
		throw new ExpressionError("EXPR_TYPE_MISMATCH", `The time to wait until must evaluate to a string but got ${typeName(value)}`);
	}

	const time = parseTime(value);
	if (time === null) {
		// Without the value, as above.
		throw new NodeInputError("The time to wait until is not a date and time in ISO 8601 form with a time zone");
	}
	return time;
}

/** Returns why an `until` can never work, or null if it can. A template is only parsed: what it renders is known at run time. */
function untilProblem(until: string): string | null {
	let template;
	try {
		collectReferences(until);
		template = parseTemplate(until);
	} catch (error) {
		return errorMessage(error);
	}

	if (hasExpressions(template)) return null;
	return parseTime(until) === null ? TIME_FORM : null;
}

const TIME_PATTERN = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?(Z|[+-]\d{2}:\d{2})$/;

/**
 * Reads a date and time in ISO 8601 form: `2026-12-24T18:00:00Z`, the seconds
 * and their fraction optional, the time zone `Z` or `±hh:mm` and never left
 * out, since a time without one means a different moment on every server.
 * Returns null for anything else, and for a date that does not exist:
 * `Date.parse` would take the 30th of February for the 2nd of March.
 */
function parseTime(text: string): Date | null {
	const match = TIME_PATTERN.exec(text);
	if (!match) return null;

	const [, year, month, day, hour, minute, second = "00", fraction = "", zone] = match;
	if (Number(month) < 1 || Number(month) > 12) return null;
	if (Number(day) < 1 || Number(day) > daysInMonth(Number(year), Number(month))) return null;
	if (Number(hour) > 23 || Number(minute) > 59 || Number(second) > 59) return null;
	if (zone !== "Z" && (Number(zone.slice(1, 3)) > 23 || Number(zone.slice(4, 6)) > 59)) return null;

	// A fraction finer than a millisecond is cut off, not rounded.
	const milliseconds = fraction.slice(0, 3).padEnd(3, "0");
	const time = Date.parse(`${year}-${month}-${day}T${hour}:${minute}:${second}.${milliseconds}${zone}`);
	return Number.isNaN(time) ? null : new Date(time);
}

function daysInMonth(year: number, month: number): number {
	// Day 0 of the next month is the last day of this one.
	return new Date(Date.UTC(year, month, 0)).getUTCDate();
}
