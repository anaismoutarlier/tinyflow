import { WorkflowHeader } from "@/components/workflow/WorkflowHeader";

export default function WorkflowPage() {
	return (
		<main className="grid grid-rows-[auto_1fr] w-full max-w-full h-full bg-subtle-5">
			<WorkflowHeader
				projectId="1"
				projectName="Customer operations"
				name="Webhook triage"
				updatedAt={new Date()}
				status="published"
				version="v3"
				nbNodes={6}
			/>
		</main>
	);
}
