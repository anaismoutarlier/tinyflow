import { Router } from "express";
import { validateWorkflow, type NodeRegistry } from "@tinyflow/engine";
import { ValidateWorkflowRequestSchema, type ValidateWorkflowResponse } from "@tinyflow/schemas";
import { parseBody } from "./http.js";

export interface WorkflowsRouterOptions {
	registry: NodeRegistry;
}

/** Workflow routes (system-design §11.3). */
export function createWorkflowsRouter({ registry }: WorkflowsRouterOptions): Router {
	const router = Router();

	// Validates a definition that is not saved anywhere. A body of the wrong
	// shape is a 400; structural errors are the answer, so they come with a 200.
	router.post("/workflows/validate", (req, res) => {
		const { definition } = parseBody(ValidateWorkflowRequestSchema, req.body);
		const result: ValidateWorkflowResponse = validateWorkflow(definition, registry);
		res.json(result);
	});

	return router;
}
