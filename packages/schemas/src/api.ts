import { z } from "zod";
import { NodeCategorySchema, NodeKindSchema, WorkflowDefinitionSchema } from "./workflow.js";

// Request and response bodies of the HTTP API (system-design §11). They live
// here rather than in apps/api so that the web app can parse the same shapes.
// Request schemas are strict: a key the route does not know is refused, not ignored.

// --- Errors ---

// What a client branches on. The list grows with the routes.
export const ApiErrorCodeSchema = z.enum([
	"MALFORMED_JSON", // 400: the body is not JSON
	"VALIDATION_FAILED", // 400: the request does not have the expected shape
	"UNAUTHENTICATED", // 401: no session
	"INVALID_CREDENTIALS", // 401: login refused
	"NOT_FOUND", // 404: unknown route or resource, or a resource of another user
	"PAYLOAD_TOO_LARGE", // 413
	"UNSUPPORTED_MEDIA_TYPE", // 415: a body that is not application/json
	"INTERNAL_ERROR", // 500
]);

export type ApiErrorCode = z.infer<typeof ApiErrorCodeSchema>;

export const ApiErrorResponseSchema = z.object({
	// For people. The wording may change; `code` does not.
	error: z.string(),
	code: ApiErrorCodeSchema,
	details: z.array(z.unknown()).optional(),
});

export type ApiErrorResponse = z.infer<typeof ApiErrorResponseSchema>;

// One entry of `details` in a 400 VALIDATION_FAILED: where in the body, and what is wrong there.
export const ValidationIssueSchema = z.object({
	path: z.array(z.union([z.string(), z.number()])),
	message: z.string(),
});

export type ValidationIssue = z.infer<typeof ValidationIssueSchema>;

// --- Workflow validation ---

export const ValidateWorkflowRequestSchema = z.object({ definition: WorkflowDefinitionSchema }).strict();

export type ValidateWorkflowRequest = z.infer<typeof ValidateWorkflowRequestSchema>;

// A structural problem found by the graph validator. `code` is one of the
// validator's codes (NO_TRIGGER, CYCLE_DETECTED, ...), not an ApiErrorCode.
export const WorkflowValidationErrorSchema = z.object({
	code: z.string(),
	message: z.string(),
	nodeId: z.string().optional(),
	edgeId: z.string().optional(),
});

export type WorkflowValidationError = z.infer<typeof WorkflowValidationErrorSchema>;

export const ValidateWorkflowResponseSchema = z.object({
	valid: z.boolean(),
	errors: z.array(WorkflowValidationErrorSchema),
});

export type ValidateWorkflowResponse = z.infer<typeof ValidateWorkflowResponseSchema>;

// --- Node catalog ---

export const NodeTypeSchema = z.object({
	kind: NodeKindSchema,
	category: NodeCategorySchema,
	ports: z.object({
		inputs: z.array(z.string()),
		outputs: z.array(z.string()),
	}),
	// JSON Schema generated from the node's config schema. A hint for building
	// forms: rules it cannot express are only enforced by the validator.
	configSchema: z.record(z.unknown()),
});

export type NodeType = z.infer<typeof NodeTypeSchema>;

export const NodeTypesResponseSchema = z.object({ nodeTypes: z.array(NodeTypeSchema) });

export type NodeTypesResponse = z.infer<typeof NodeTypesResponseSchema>;
