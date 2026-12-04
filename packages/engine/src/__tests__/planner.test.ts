import { describe, it, expect } from "vitest";
import type { NodeKind, WorkflowDefinition, WorkflowEdge, WorkflowNode } from "@tinyflow/schemas";
import { GraphPlanner } from "../planner.js";

const node = (id: string, kind: NodeKind = "log"): WorkflowNode => ({ id, kind, config: {}, position: { x: 0, y: 0 } });

const edge = (fromId: string, toId: string, port = "default"): WorkflowEdge => ({
	id: `${fromId}:${port}->${toId}`,
	from: { nodeId: fromId, port },
	to: { nodeId: toId, port: "default" },
});

const workflow = (nodes: WorkflowNode[], edges: WorkflowEdge[]): WorkflowDefinition => ({
	schemaVersion: 1,
	id: "wf-1",
	version: 1,
	nodes,
	edges,
});

//                      ┌─ true ─► yes ─► yesEnd
// trigger ─► branch ───┤
//                      └─ false ─► no ─► inner ─┬─ true ─► innerYes
//                                               └─ false ─► innerNo
const branching = workflow(
	[
		node("trigger", "manualTrigger"),
		node("branch", "ifElse"),
		node("yes"),
		node("yesEnd", "end"),
		node("no"),
		node("inner", "ifElse"),
		node("innerYes", "end"),
		node("innerNo", "end"),
	],
	[
		edge("trigger", "branch"),
		edge("branch", "yes", "true"),
		edge("yes", "yesEnd"),
		edge("branch", "no", "false"),
		edge("no", "inner"),
		edge("inner", "innerYes", "true"),
		edge("inner", "innerNo", "false"),
	],
);

describe("GraphPlanner.planNext", () => {
	const planner = new GraphPlanner();

	it("continues with the node behind the selected port", () => {
		expect(planner.planNext(branching, "trigger", "default")).toEqual({ next: ["branch"], skipped: [] });
	});

	it("skips the whole subtree behind a port that was not selected", () => {
		const plan = planner.planNext(branching, "branch", "true");
		expect(plan.next).toEqual(["yes"]);
		expect([...plan.skipped].sort()).toEqual(["inner", "innerNo", "innerYes", "no"]);
	});

	it("skips only the other side when the false port is selected", () => {
		const plan = planner.planNext(branching, "branch", "false");
		expect(plan.next).toEqual(["no"]);
		expect([...plan.skipped].sort()).toEqual(["yes", "yesEnd"]);
	});

	it("returns nothing for a node without outgoing edges", () => {
		expect(planner.planNext(branching, "yesEnd", null)).toEqual({ next: [], skipped: [] });
	});

	it("fans out to every edge that leaves the selected port", () => {
		const fanOut = workflow(
			[node("trigger", "manualTrigger"), node("a"), node("b"), node("aEnd", "end")],
			[edge("trigger", "a"), edge("trigger", "b"), edge("a", "aEnd")],
		);
		expect(planner.planNext(fanOut, "trigger", "default")).toEqual({ next: ["a", "b"], skipped: [] });
	});

	it("lists a target once even if two edges lead to it", () => {
		const doubled = workflow([node("trigger", "manualTrigger"), node("a")], [edge("trigger", "a"), { ...edge("trigger", "a"), id: "again" }]);
		expect(planner.planNext(doubled, "trigger", "default")).toEqual({ next: ["a"], skipped: [] });
	});

	it("never skips a node that the selected port still leads to", () => {
		// Not a valid workflow (shared has two incoming edges), but the planner must not contradict itself.
		const joined = workflow(
			[node("trigger", "manualTrigger"), node("branch", "ifElse"), node("shared", "end")],
			[edge("trigger", "branch"), edge("branch", "shared", "true"), edge("branch", "shared", "false")],
		);
		expect(planner.planNext(joined, "branch", "true")).toEqual({ next: ["shared"], skipped: [] });
	});

	it("skips everything downstream when no port is selected", () => {
		const plan = planner.planNext(branching, "branch", null);
		expect(plan.next).toEqual([]);
		expect([...plan.skipped].sort()).toEqual(["inner", "innerNo", "innerYes", "no", "yes", "yesEnd"]);
	});
});

describe("GraphPlanner.ancestors / descendants", () => {
	const planner = new GraphPlanner();

	it("finds every node upstream of a node", () => {
		expect([...planner.ancestors(branching, "innerNo")].sort()).toEqual(["branch", "inner", "no", "trigger"]);
		expect(planner.ancestors(branching, "trigger").size).toBe(0);
	});

	it("finds every node downstream of a node", () => {
		expect([...planner.descendants(branching, "no")].sort()).toEqual(["inner", "innerNo", "innerYes"]);
		expect(planner.descendants(branching, "yesEnd").size).toBe(0);
	});

	it("does not include the node itself, and terminates on a cyclic graph", () => {
		const cyclic = workflow([node("a"), node("b")], [edge("a", "b"), edge("b", "a")]);
		expect([...planner.descendants(cyclic, "a")].sort()).toEqual(["b"]);
		expect([...planner.ancestors(cyclic, "a")].sort()).toEqual(["b"]);
	});

	it("returns an empty set for an unknown node", () => {
		expect(planner.descendants(branching, "nope").size).toBe(0);
		expect(planner.ancestors(branching, "nope").size).toBe(0);
	});
});
