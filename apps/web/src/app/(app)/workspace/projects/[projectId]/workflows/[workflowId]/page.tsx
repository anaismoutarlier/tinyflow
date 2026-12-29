import { WorkflowHeader } from "@/components/workflow/WorkflowHeader";
import { Canvas } from "@/components/workflow/Canvas";
import { WorkflowDefinition } from "@tinyflow/schemas";

const workflow: WorkflowDefinition = {
	schemaVersion: 1,
	id: "550e8400-e29b-41d4-a716-446655440000",
	version: 1,
	nodes: [
		{
			id: "550e8400-e29b-41d4-a716-446655440001",
			kind: "manualTrigger" as const,
			name: "Trigger",
			config: {},
			position: { x: 0, y: 0 },
		},
		{
			id: "550e8400-e29b-41d4-a716-446655440002",
			kind: "end" as const,
			name: "End",
			config: {},
			position: { x: 100, y: 100 },
		},
	],
	edges: [
		{
			id: "550e8400-e29b-41d4-a716-446655440003",
			from: { nodeId: "550e8400-e29b-41d4-a716-446655440001", port: "default" },
			to: { nodeId: "550e8400-e29b-41d4-a716-446655440002", port: "default" },
		},
	],
};

export default function WorkflowPage() {
	return (
		<main className="grid grid-rows-[auto_1fr] w-full max-w-full min-h-screen bg-subtle-5">
			<WorkflowHeader
				projectId="1"
				projectName="Customer operations"
				name="Webhook triage"
				updatedAt={new Date()}
				status="published"
				version="v3"
				nbNodes={6}
			/>
			<div className="w-full h-full self-stretch">
				<Canvas workflow={workflow} />
			</div>
		</main>
	);
}
