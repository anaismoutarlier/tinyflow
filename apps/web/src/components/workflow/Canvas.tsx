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
} from "@xyflow/react";
import type { WorkflowDefinition } from "@tinyflow/schemas";
import { Node } from "./Node";

const nodeTypes = {
	workflowNode: Node,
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
			<Controls orientation="horizontal" style={{ borderRadius: 20, overflow: "hidden" }} />
			<MiniMap />
			<Background variant={BackgroundVariant.Dots} gap={12} size={1} color="rgba(160, 163, 154, 0.38)" bgColor="#F2F2ED" />
		</ReactFlow>
	);
}
