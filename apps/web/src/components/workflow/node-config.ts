import { Zap, Play, Move3D, Globe, Logs, Check, type LucideIcon, Timer, ListFilter, createLucideIcon } from "lucide-react";
import type { NodeKind } from "@tinyflow/schemas";
import { type HandleProps, Position } from "@xyflow/react";

const TRIGGER_NODE_BG = "bg-trigger-node-background";
const TRIGGER_NODE_COLOR = "var(--trigger-node-background)";
const TRANSFORM_NODE_BG = "bg-transform-node-background";
const TRANSFORM_NODE_COLOR = "var(--transform-node-background)";
const CONDITION_NODE_BG = "bg-condition-node-background";
const CONDITION_NODE_COLOR = "var(--condition-node-background)";
const REQUEST_NODE_BG = "bg-request-node-background";
const REQUEST_NODE_COLOR = "var(--request-node-background)";
const LOG_NODE_BG = "bg-log-node-background";
const LOG_NODE_COLOR = "var(--log-node-background)";
const END_NODE_BG = "bg-end-node-background";
const END_NODE_COLOR = "var(--end-node-background)";

const DARK_NODE_FG = "text-dark";
const LIGHT_NODE_FG = "text-light";

export type NodeConfig = {
	bg: string;
	text: string;
	label: string;
	icon: LucideIcon;
	radius?: string;
	handles?: HandleProps[];
	nodeColor: string;
	description: string;
	name: NodeKind;
	type: "trigger" | "action" | "end" | "debug";
};

export const NODE_TYPE_CONFIG: Record<NodeKind, NodeConfig> = {
	manualTrigger: {
		bg: TRIGGER_NODE_BG,
		text: DARK_NODE_FG,
		icon: Play,
		name: "manualTrigger",
		label: "Manual Trigger",
		radius: "rounded-tl-xs rounded-tr-xs rounded-br-xs rounded-bl-xl",
		handles: [{ type: "source", position: Position.Right, id: "default" }],
		nodeColor: TRIGGER_NODE_COLOR,
		description: "Start with a click",
		type: "trigger",
	},
	webhookTrigger: {
		bg: TRIGGER_NODE_BG,
		text: DARK_NODE_FG,
		icon: Zap,
		label: "Webhook Trigger",
		radius: "rounded-tl-xs rounded-tr-xs rounded-br-xl rounded-bl-xs",
		nodeColor: TRIGGER_NODE_COLOR,
		name: "webhookTrigger",
		description: "Receive an HTTP Request",
		handles: [{ type: "source", position: Position.Right, id: "default" }],
		type: "trigger",
	},
	scheduleTrigger: {
		bg: TRIGGER_NODE_BG,
		text: DARK_NODE_FG,
		icon: Timer,
		label: "Schedule Trigger",
		radius: "rounded-tl-xs rounded-tr-xs rounded-br-xl rounded-bl-xs",
		nodeColor: TRIGGER_NODE_COLOR,
		description: "Run tasks on a schedule",
		name: "scheduleTrigger",
		handles: [{ type: "source", position: Position.Right, id: "default" }],
		type: "trigger",
	},
	set: {
		bg: TRANSFORM_NODE_BG,
		text: DARK_NODE_FG,
		icon: Move3D,
		label: "Set",
		radius: "rounded-tl-xl rounded-tr-xs rounded-br-xl rounded-bl-xs",
		nodeColor: TRANSFORM_NODE_COLOR,
		description: "Shape your data",
		name: "set",
		type: "action",
		handles: [
			{ type: "source", position: Position.Right },
			{ type: "target", position: Position.Left },
		],
	},
	filter: {
		bg: CONDITION_NODE_BG,
		text: DARK_NODE_FG,
		icon: ListFilter,
		label: "Filter",
		radius: "rounded-tl-xl rounded-tr-xs rounded-br-xl rounded-bl-xs",
		nodeColor: CONDITION_NODE_COLOR,
		description: "Keep matching items",
		name: "filter",
		type: "action",
		handles: [
			{ type: "source", position: Position.Right },
			{ type: "target", position: Position.Left },
		],
	},
	ifElse: {
		bg: CONDITION_NODE_BG,
		text: DARK_NODE_FG,
		name: "ifElse",
		icon: createLucideIcon("CustomMergeUpIcon", [
			[
				"path",
				{
					d: "M6 3V11M9 6L6 3L3 6M6 11V16C6 17.3261 6.5268 18.5979 7.4645 19.5356C8.4021 20.4732 9.6739 21 11 21M6 11H14C15.0608 11 16.0783 10.5786 16.8284 9.8284C17.5785 9.0783 18 8.0609 18 7V3M21 6L18 3L15 6",
					key: "main-path",
				},
			],
		]),
		handles: [
			{ type: "target", position: Position.Left, id: "default" },
			{ type: "source", position: Position.Right, id: "true" },
			{ type: "source", position: Position.Right, id: "false" },
		],
		label: "If / Else",
		radius: "rounded-tl-xl rounded-tr-xs rounded-br-xl rounded-bl-xs",
		nodeColor: CONDITION_NODE_COLOR,
		description: "Choose a branch",
		type: "action",
	},
	httpRequest: {
		bg: REQUEST_NODE_BG,
		text: LIGHT_NODE_FG,
		icon: Globe,
		name: "httpRequest",
		label: "HTTP Request",
		radius: "rounded-tl-xl rounded-tr-xs rounded-br-xl rounded-bl-xs",
		nodeColor: REQUEST_NODE_COLOR,
		description: "Call an external API",
		type: "action",
		handles: [
			{ type: "source", position: Position.Right },
			{ type: "target", position: Position.Left },
		],
	},
	delay: {
		bg: TRANSFORM_NODE_BG,
		text: DARK_NODE_FG,
		icon: Timer,
		label: "Delay",
		radius: "rounded-tl-xl rounded-tr-xs rounded-br-xl rounded-bl-xs",
		nodeColor: TRANSFORM_NODE_COLOR,
		description: "Pause, then resume",
		name: "delay",
		type: "action",
		handles: [
			{ type: "source", position: Position.Right },
			{ type: "target", position: Position.Left },
		],
	},
	log: {
		bg: LOG_NODE_BG,
		text: DARK_NODE_FG,
		icon: Logs,
		label: "Log / Debug",
		radius: "rounded-tl-xl rounded-tr-xs rounded-br-xl rounded-bl-xs",
		nodeColor: LOG_NODE_COLOR,
		description: "Inspect useful data",
		name: "log",
		type: "debug",
		handles: [
			{ type: "source", position: Position.Right },
			{ type: "target", position: Position.Left },
		],
	},
	end: {
		bg: END_NODE_BG,
		text: DARK_NODE_FG,
		icon: Check,
		label: "End / Return",
		radius: "rounded-tl-xs rounded-tr-xs rounded-br-xl rounded-bl-xs",
		handles: [{ type: "target", position: Position.Left, id: "default" }],
		nodeColor: END_NODE_COLOR,
		description: "Finish the workflow",
		name: "end",
		type: "end",
	},
};
