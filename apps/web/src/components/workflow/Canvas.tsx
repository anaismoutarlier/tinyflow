"use client";
import { useCallback } from "react";
import {
	ReactFlow,
	addEdge,
	BackgroundVariant,
	OnConnect,
	useEdgesState,
	useNodesState,
	Controls,
	MiniMap,
	Background,
	GetMiniMapNodeAttribute,
} from "@xyflow/react";
import type { NodeKind, WorkflowDefinition } from "@tinyflow/schemas";
import { Node } from "./Node";
import { NODE_TYPE_CONFIG } from "./node-config";

const nodeTypes = {
	workflowNode: Node,
};

const getNodeColor: GetMiniMapNodeAttribute = (node) => {
	const nodeConfig = NODE_TYPE_CONFIG[node.data.kind as NodeKind];
	return nodeConfig.nodeColor;
};

export function Canvas({ workflow }: { workflow: WorkflowDefinition }) {
	const initialNodes = workflow.nodes.map(({ position, id, ...n }) => ({ id, position, type: "workflowNode", data: { ...n, id } }));
	const initialEdges = workflow.edges.map(({ id, from, to }) => ({
		id,
		source: from.nodeId,
		sourceHandle: from.port,
		targetHandle: to.port,
		target: to.nodeId,
	}));
	const [nodes, setNodes, onNodesChange] = useNodesState(initialNodes);
	const [edges, setEdges, onEdgesChange] = useEdgesState(initialEdges);

	void setNodes;
	const onConnect: OnConnect = useCallback((params) => setEdges((edgesSnapshot) => addEdge(params, edgesSnapshot)), [setEdges]);
	return (
		<ReactFlow
			nodes={nodes}
			edges={edges}
			onNodesChange={onNodesChange}
			onEdgesChange={onEdgesChange}
			onConnect={onConnect}
			fitView
			forceColorMode="light"
			nodeTypes={nodeTypes}
		>
			<Controls
				orientation="horizontal"
				style={{ borderRadius: 20, overflow: "hidden", boxShadow: "none", border: `1px solid var(--subtle-6)` }}
			/>
			<MiniMap nodeColor={getNodeColor} nodeStrokeWidth={2} pannable zoomable />
			<Background variant={BackgroundVariant.Dots} gap={12} size={1} color="rgba(160, 163, 154, 0.38)" bgColor="#F2F2ED" />
		</ReactFlow>
	);
}
