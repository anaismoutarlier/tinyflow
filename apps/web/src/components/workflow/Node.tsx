import { type Node, type NodeProps, Handle, Position, type HandleProps } from "@xyflow/react";
import type { WorkflowNode, NodeKind } from "@tinyflow/schemas";
import { Zap, Play, Move3D, DiagramFlowHorizontal, Globe, Logs, Check, type LucideIcon, Timer, ListFilter } from "lucide-react";
import { cn } from "cn";

export type XYFlowWorkflowNode = Node<WorkflowNode, "workflowNode">;

const TRIGGER_NODE_BG = "bg-trigger-node-background";
const TRANSFORM_NODE_BG = "bg-transform-node-background";
const CONDITION_NODE_BG = "bg-condition-node-background";
const REQUEST_NODE_BG = "bg-request-node-background";
const LOG_NODE_BG = "bg-log-node-background";
const END_NODE_BG = "bg-end-node-background";

const DARK_NODE_FG = "text-dark";
const LIGHT_NODE_FG = "text-light";

const NODE_TYPE_CONFIG: Record<
	NodeKind,
	{ bg: string; text: string; label: string; icon: LucideIcon; radius?: string; handles?: HandleProps[] }
> = {
	manualTrigger: {
		bg: TRIGGER_NODE_BG,
		text: DARK_NODE_FG,
		icon: Play,
		label: "Manual Trigger",
		radius: "rounded-tl-xs rounded-tr-xs rounded-br-xs rounded-bl-xl",
		handles: [{ type: "source", position: Position.Right, id: "default" }],
	},
	webhookTrigger: {
		bg: TRIGGER_NODE_BG,
		text: DARK_NODE_FG,
		icon: Zap,
		label: "Webhook Trigger",
		radius: "rounded-tl-xs rounded-tr-xs rounded-br-xl rounded-bl-xs",
	},
	scheduleTrigger: {
		bg: TRIGGER_NODE_BG,
		text: DARK_NODE_FG,
		icon: Timer,
		label: "Schedule Trigger",
		radius: "rounded-tl-xs rounded-tr-xs rounded-br-xl rounded-bl-xs",
	},
	set: {
		bg: TRANSFORM_NODE_BG,
		text: DARK_NODE_FG,
		icon: Move3D,
		label: "Set",
		radius: "rounded-tl-xl rounded-tr-xs rounded-br-xl rounded-bl-xs",
	},
	filter: {
		bg: CONDITION_NODE_BG,
		text: DARK_NODE_FG,
		icon: ListFilter,
		label: "Filter",
		radius: "rounded-tl-xl rounded-tr-xs rounded-br-xl rounded-bl-xs",
	},
	ifElse: {
		bg: CONDITION_NODE_BG,
		text: DARK_NODE_FG,
		icon: DiagramFlowHorizontal,
		label: "If / Else",
		radius: "rounded-tl-xl rounded-tr-xs rounded-br-xl rounded-bl-xs",
	},
	httpRequest: {
		bg: REQUEST_NODE_BG,
		text: LIGHT_NODE_FG,
		icon: Globe,
		label: "HTTP Request",
		radius: "rounded-tl-xl rounded-tr-xs rounded-br-xl rounded-bl-xs",
	},
	delay: {
		bg: TRANSFORM_NODE_BG,
		text: DARK_NODE_FG,
		icon: Timer,
		label: "Delay",
		radius: "rounded-tl-xl rounded-tr-xs rounded-br-xl rounded-bl-xs",
	},
	log: {
		bg: LOG_NODE_BG,
		text: DARK_NODE_FG,
		icon: Logs,
		label: "Log / Debug",
		radius: "rounded-tl-xl rounded-tr-xs rounded-br-xl rounded-bl-xs",
	},
	end: {
		bg: END_NODE_BG,
		text: DARK_NODE_FG,
		icon: Check,
		label: "End / Return",
		radius: "rounded-tl-xs rounded-tr-xs rounded-br-xl rounded-bl-xs",
		handles: [{ type: "target", position: Position.Left, id: "default" }],
	},
};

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
