import { type Node, type NodeProps, Handle } from "@xyflow/react";
import type { WorkflowNode } from "@tinyflow/schemas";
import { NODE_TYPE_CONFIG } from "./node-config";

import { cn } from "cn";

export type XYFlowWorkflowNode = Node<WorkflowNode, "workflowNode">;

export function Node({ data }: NodeProps<XYFlowWorkflowNode>) {
	const kind = data.kind;
	const config = NODE_TYPE_CONFIG[kind];

	const Icon = config.icon;

	const resolvedHandles = config.handles ?? [];
	return (
		<article className="inline-flex flex-col justify-start items-start gap-1.5">
			<div
				className={cn(
					"self-stretch p-2.5 bg-surface shadow-1 outline outline-[0.87px] outline-offset-[-0.87px] outline-subtle-3 flex flex-col justify-start items-start gap-2",
					config.radius,
				)}
			>
				<div className="size- inline-flex justify-start items-center gap-1.5">
					<div className={cn("size-6 relative rounded-lg flex items-center justify-center shrink-0", config.bg)}>
						<Icon className={config.text} size={12} strokeWidth={1.5} />
					</div>
					<div className="justify-start text-subtle-1 text-xxs font-semibold uppercase font-heading leading-tight tracking-wide">
						{config.label}
					</div>
				</div>
				{data.name && (
					<div className="self-stretch justify-start text-dark text-xxs font-semibold font-sans leading-tight">{data.name}</div>
				)}
			</div>
			{resolvedHandles.map((h, i) => (
				<Handle key={h.id ?? `${data.id}-handle-${i}`} {...h} />
			))}
			{/* <div className="self-stretch justify-start text-subtle-1 text-[9.52px] font-normal font-sans leading-3">
				POST /hooks/triage
			</div> */}
		</article>
	);
}
