"use client";
import { useCallback, useState, useEffect, useRef } from "react";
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
	useReactFlow,
	ReactFlowProvider,
} from "@xyflow/react";
import type { NodeKind, WorkflowDefinition } from "@tinyflow/schemas";
import { Node } from "./Node";
import { NODE_TYPE_CONFIG } from "./node-config";
import { AddNodeDrawer } from "./AddNodeDrawer";

const nodeTypes = {
	workflowNode: Node,
};

const getNodeColor: GetMiniMapNodeAttribute = (node) => {
	const nodeConfig = NODE_TYPE_CONFIG[node.data.kind as NodeKind];
	return nodeConfig.nodeColor;
};

export function InnerCanvas({ workflow }: { workflow: WorkflowDefinition }) {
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
	const [openPanel, setOpenPanel] = useState<"addNode" | "configureNode" | null>(null);
	const [drawerDirection, setDrawerDirection] = useState<"vertical" | "horizontal">(window.innerWidth < 768 ? "vertical" : "horizontal");
	const newNodePosition = useRef<{ x: number; y: number }>({ x: 0, y: 0 });
	const { screenToFlowPosition } = useReactFlow();

	void setNodes;
	const onConnect: OnConnect = useCallback((params) => setEdges((edgesSnapshot) => addEdge(params, edgesSnapshot)), [setEdges]);

	useEffect(() => {
		function handleResize() {
			setDrawerDirection(window.innerWidth < 480 ? "vertical" : "horizontal");
		}

		window.addEventListener("resize", handleResize);

		return () => {
			window.removeEventListener("resize", handleResize);
		};
	}, []);

	const handlePaneClick = useCallback(
		(event: React.MouseEvent<Element, MouseEvent>) => {
			const flowPosition = screenToFlowPosition({
				x: event.clientX,
				y: event.clientY,
			});
			newNodePosition.current = flowPosition;
			setOpenPanel((prev) => (prev ? null : "addNode"));
		},
		[screenToFlowPosition],
	);

	const handleToggleOpen = useCallback((open: boolean, panel: "addNode" | "configureNode") => {
		setOpenPanel(!open ? null : panel);
	}, []);

	const constructNewNode = (nodeKind: NodeKind) => {
		const nodeConfig = NODE_TYPE_CONFIG[nodeKind];
		const position = newNodePosition.current;
		const nbCurrentNodeKind = nodes.filter((el) => el.data.kind === nodeKind).length;
		const name = `${nodeConfig.label} ${nbCurrentNodeKind + 1}`;
		const id = `tmp-${nodeKind}-${nbCurrentNodeKind + 1}`;
		setNodes((nodes) => [...nodes, { position, type: "workflowNode", id, data: { name, kind: nodeKind, id, config: {} } }]);
	};

	const handleSelectNodeType = (nodeKind: NodeKind) => {
		constructNewNode(nodeKind);
		setOpenPanel(null);
	};

	return (
		<>
			<ReactFlow
				nodes={nodes}
				edges={edges}
				onNodesChange={onNodesChange}
				onEdgesChange={onEdgesChange}
				onConnect={onConnect}
				onPaneClick={handlePaneClick}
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
			<AddNodeDrawer
				drawerDirection={drawerDirection}
				open={openPanel === "addNode"}
				toggleOpen={(open) => handleToggleOpen(open, "addNode")}
				onSelectNodeType={handleSelectNodeType}
			/>
		</>
	);
}

export const Canvas = ({ workflow }: { workflow: WorkflowDefinition }) => {
	return (
		<ReactFlowProvider>
			<InnerCanvas workflow={workflow} />
		</ReactFlowProvider>
	);
};
