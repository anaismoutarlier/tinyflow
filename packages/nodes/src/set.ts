import { z } from "zod";
import { collectReferences, formatPath, hasOwn, parsePath, resolveDeep } from "@tinyflow/expressions";
import { NodeInputError, type NodeDefinition } from "@tinyflow/schemas";
import { JsonSchema, checkTemplates, defineOwn, errorMessage, isPlainObject, typeName } from "./shared.js";

export const MAX_SET_FIELDS = 100;

const SetFieldSchema = z
	.object({
		// Target path in the output, e.g. `status` or `customer.address.city`
		name: z.string(),
		// Any JSON; strings inside it may contain {{ expressions }}
		value: JsonSchema,
	})
	.strict();

const SetConfigSchema = z
	.object({
		// merge: write the fields into a copy of the input. replace: output only the fields.
		mode: z.enum(["merge", "replace"]).default("merge"),
		fields: z.array(SetFieldSchema).max(MAX_SET_FIELDS),
	})
	.strict()
	.superRefine((config, ctx) => {
		const earlier: { path: string[]; name: string }[] = [];

		config.fields.forEach((field, index) => {
			checkTemplates(field.value, ctx, ["fields", index, "value"]);

			const issue = (message: string) => ctx.addIssue({ code: z.ZodIssueCode.custom, message, path: ["fields", index, "name"] });

			let path: string[];
			try {
				path = parseTargetPath(field.name);
			} catch (error) {
				issue(errorMessage(error));
				return;
			}

			for (const other of earlier) {
				if (isPrefix(path, other.path)) {
					// Covers the exact duplicate too. The reverse (parent first, then a
					// child) is fine: the later field writes into the earlier one.
					const what = path.length === other.path.length ? "is set more than once" : `would overwrite the earlier field "${other.name}"`;
					issue(`Field "${field.name}" ${what}`);
					return;
				}
			}
			earlier.push({ path, name: field.name });
		});
	});

export type SetConfig = z.infer<typeof SetConfigSchema>;

/**
 * Builds an object from literal values and references.
 *
 * Every value is resolved against the node's original input (and the trigger
 * and upstream outputs), not against fields written earlier in the same node,
 * so the result does not depend on reading half-updated data.
 */
export const setNode: NodeDefinition<SetConfig> = {
	kind: "set",
	category: "transform",
	configSchema: SetConfigSchema,
	ports: {
		inputs: ["default"],
		outputs: ["default"],
	},
	references(config) {
		return collectReferences(config.fields.map((field) => field.value));
	},
	async execute(config, input, context) {
		const output = config.mode === "replace" ? {} : copyOfInput(input);

		for (const field of config.fields) {
			writePath(output, parseTargetPath(field.name), resolveDeep(field.value, context.scope), field.name);
		}

		return {
			type: "success",
			output,
			selectedPort: "default",
		};
	},
};

// A target path names object properties only. Writing to an array index would
// need rules for gaps and out-of-range indexes; build the array as a value instead.
function parseTargetPath(name: string): string[] {
	const segments = parsePath(name);
	const path: string[] = [];
	for (const segment of segments) {
		if (typeof segment !== "string") {
			throw new Error(`Field name "${name}" contains the array index [${segment}]; a field can only be written to an object property`);
		}
		path.push(segment);
	}
	return path;
}

function isPrefix(prefix: string[], path: string[]): boolean {
	return prefix.length <= path.length && prefix.every((segment, i) => segment === path[i]);
}

function copyOfInput(input: unknown): Record<string, unknown> {
	if (input === null || input === undefined) return {};
	if (!isPlainObject(input)) {
		throw new NodeInputError(`Set node needs an object as input to merge into, but got ${typeName(input)}`);
	}
	return { ...input };
}

// Copies each object on the way down before writing into it, so the input
// (which `target` still shares its nested objects with) is never modified.
function writePath(target: Record<string, unknown>, path: string[], value: unknown, name: string): void {
	let current = target;

	for (let i = 0; i < path.length - 1; i++) {
		const key = path[i];
		let next: Record<string, unknown>;

		if (!hasOwn(current, key)) {
			next = {};
		} else {
			const existing = current[key];
			if (!isPlainObject(existing)) {
				throw new NodeInputError(
					`Cannot set field "${name}": ${formatPath("", path.slice(0, i + 1))} is ${typeName(existing)}, not an object`,
				);
			}
			next = { ...existing };
		}

		defineOwn(current, key, next);
		current = next;
	}

	defineOwn(current, path[path.length - 1], value);
}
