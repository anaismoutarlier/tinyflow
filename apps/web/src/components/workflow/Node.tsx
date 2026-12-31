import { type Node, type NodeProps, Handle, HandleProps, Position } from "@xyflow/react";
import type { WorkflowNode } from "@tinyflow/schemas";
import { NODE_TYPE_CONFIG } from "./node-config";

import { cn } from "cn";

export type XYFlowWorkflowNode = Node<WorkflowNode, "workflowNode">;

const OFFSET_DIRECTIONS = {
	[Position.Left]: "top",
	[Position.Right]: "top",
	[Position.Top]: "left",
	[Position.Bottom]: "left",
};

const calcHandleOffsets = (handles: HandleProps[]) => {
	const counts = {
		[Position.Left]: 0,
		[Position.Right]: 0,
		[Position.Top]: 0,
		[Position.Bottom]: 0,
	};

	const used = structuredClone(counts);

	handles.forEach((h) => {
		counts[h.position]++;
	});

	return handles.map((h) => {
		const count = counts[h.position];
		const usedCount = used[h.position];
		const offset = `${((usedCount + 1) / (count + 1)) * 100}%`;
		const offsetDirection = OFFSET_DIRECTIONS[h.position];
		used[h.position]++;
		return { ...h, offset, offsetDirection };
	});
};

export function Node({ data }: NodeProps<XYFlowWorkflowNode>) {
	const kind = data.kind;
	const config = NODE_TYPE_CONFIG[kind];

	const Icon = config.icon;

	const resolvedHandles = calcHandleOffsets(config.handles ?? []);
	return (
		<article className="inline-flex flex-col justify-start items-start gap-1.5">
			<div
				className={cn(
					"self-stretch py-2.5 px-4 bg-surface shadow-1 outline outline-[0.87px] outline-offset-[-0.87px] outline-subtle-3 flex flex-col justify-start items-start gap-2",
					config.radius,
				)}
			>
				<div className="size- inline-flex justify-start items-center gap-1.5">
					<div className={cn("size-6 relative rounded-lg flex items-center justify-center shrink-0", config.bg)}>
						<Icon className={config.text} size={12} strokeWidth={1.5} />
					</div>
					<div className="justify-start text-subtle-2 text-xxs font-semibold uppercase font-heading leading-tight tracking-wide">
						{config.label}
					</div>
				</div>
				{data.name && (
					<div className="self-stretch justify-start text-subtle-1 text-xs font-medium font-sans leading-tight">{data.name}</div>
				)}
			</div>
			{resolvedHandles.map(({ offsetDirection, ...h }, i) => (
				<Handle key={h.id ?? `${data.id}-handle-${i}`} id={data.id} {...h} style={{ [offsetDirection]: h.offset }} />
			))}
			{/* <div className="self-stretch justify-start text-subtle-1 text-[9.52px] font-normal font-sans leading-3">
				POST /hooks/triage
			</div> */}
		</article>
	);
}
