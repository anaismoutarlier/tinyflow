import { Zap, Play, Move3D, DiagramFlowHorizontal, Globe, Logs, Check, type LucideIcon, Timer, ListFilter } from "lucide-react";
import type { NodeKind } from "@tinyflow/schemas";
import { type HandleProps, Position } from "@xyflow/react";

const TRIGGER_NODE_BG = "bg-trigger-node-background";
const TRIGGER_NODE_COLOR = "#ffe50d";
const TRANSFORM_NODE_BG = "bg-transform-node-background";
const TRANSFORM_NODE_COLOR = "#66ffca";
const CONDITION_NODE_BG = "bg-condition-node-background";
const CONDITION_NODE_COLOR = "#f5d6f2";
const REQUEST_NODE_BG = "bg-request-node-background";
const REQUEST_NODE_COLOR = "#fd89e2";
const LOG_NODE_BG = "bg-log-node-background";
const LOG_NODE_COLOR = "#a2d6f9";
const END_NODE_BG = "bg-end-node-background";
const END_NODE_COLOR = "#ff6700";

const DARK_NODE_FG = "text-dark";
const LIGHT_NODE_FG = "text-light";

export const NODE_TYPE_CONFIG: Record<
	NodeKind,
	{ bg: string; text: string; label: string; icon: LucideIcon; radius?: string; handles?: HandleProps[]; nodeColor: string }
> = {
	manualTrigger: {
		bg: TRIGGER_NODE_BG,
		text: DARK_NODE_FG,
		icon: Play,
		label: "Manual Trigger",
		radius: "rounded-tl-xs rounded-tr-xs rounded-br-xs rounded-bl-xl",
		handles: [{ type: "source", position: Position.Right, id: "default" }],
		nodeColor: TRIGGER_NODE_COLOR,
	},
	webhookTrigger: {
		bg: TRIGGER_NODE_BG,
		text: DARK_NODE_FG,
		icon: Zap,
		label: "Webhook Trigger",
		radius: "rounded-tl-xs rounded-tr-xs rounded-br-xl rounded-bl-xs",
		nodeColor: TRIGGER_NODE_COLOR,
	},
	scheduleTrigger: {
		bg: TRIGGER_NODE_BG,
		text: DARK_NODE_FG,
		icon: Timer,
		label: "Schedule Trigger",
		radius: "rounded-tl-xs rounded-tr-xs rounded-br-xl rounded-bl-xs",
		nodeColor: TRIGGER_NODE_COLOR,
	},
	set: {
		bg: TRANSFORM_NODE_BG,
		text: DARK_NODE_FG,
		icon: Move3D,
		label: "Set",
		radius: "rounded-tl-xl rounded-tr-xs rounded-br-xl rounded-bl-xs",
		nodeColor: TRANSFORM_NODE_COLOR,
	},
	filter: {
		bg: CONDITION_NODE_BG,
		text: DARK_NODE_FG,
		icon: ListFilter,
		label: "Filter",
		radius: "rounded-tl-xl rounded-tr-xs rounded-br-xl rounded-bl-xs",
		nodeColor: CONDITION_NODE_COLOR,
	},
	ifElse: {
		bg: CONDITION_NODE_BG,
		text: DARK_NODE_FG,
		icon: DiagramFlowHorizontal,
		label: "If / Else",
		radius: "rounded-tl-xl rounded-tr-xs rounded-br-xl rounded-bl-xs",
		nodeColor: CONDITION_NODE_COLOR,
	},
	httpRequest: {
		bg: REQUEST_NODE_BG,
		text: LIGHT_NODE_FG,
		icon: Globe,
		label: "HTTP Request",
		radius: "rounded-tl-xl rounded-tr-xs rounded-br-xl rounded-bl-xs",
		nodeColor: REQUEST_NODE_COLOR,
	},
	delay: {
		bg: TRANSFORM_NODE_BG,
		text: DARK_NODE_FG,
		icon: Timer,
		label: "Delay",
		radius: "rounded-tl-xl rounded-tr-xs rounded-br-xl rounded-bl-xs",
		nodeColor: TRANSFORM_NODE_COLOR,
	},
	log: {
		bg: LOG_NODE_BG,
		text: DARK_NODE_FG,
		icon: Logs,
		label: "Log / Debug",
		radius: "rounded-tl-xl rounded-tr-xs rounded-br-xl rounded-bl-xs",
		nodeColor: LOG_NODE_COLOR,
	},
	end: {
		bg: END_NODE_BG,
		text: DARK_NODE_FG,
		icon: Check,
		label: "End / Return",
		radius: "rounded-tl-xs rounded-tr-xs rounded-br-xl rounded-bl-xs",
		handles: [{ type: "target", position: Position.Left, id: "default" }],
		nodeColor: END_NODE_COLOR,
	},
};
