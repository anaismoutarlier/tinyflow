import { NODE_TYPE_CONFIG, type NodeConfig } from "./node-config";
import type { NodeKind } from "@tinyflow/schemas";
import { Drawer, DrawerContent } from "../ui/drawer";
import { Field } from "../ui/field";
import { Input } from "../ui/input";
import { Search } from "lucide-react";

export function NodeOption({
	label,
	description,
	icon: Icon,
	name,
	nodeColor,
	onSelectNodeType,
}: NodeConfig & { onSelectNodeType?: (node: NodeKind) => void }) {
	return (
		<button
			className="self-stretch inline-flex justify-start items-center gap-2"
			onClick={() => onSelectNodeType && onSelectNodeType(name)}
		>
			<Icon size={18} style={{ color: nodeColor }} />
			<div className="inline-flex flex-col justify-start items-start gap-0.5">
				<h5 className="text-subtle-1 text-sm font-medium font-sans leading-none">{label}</h5>
				<span className="text-subtle-1 text-xs font-normal text-left font-sans leading-tight">{description}</span>
			</div>
		</button>
	);
}

const groupByType = (obj: Record<NodeKind, NodeConfig>) => {
	const res: Partial<Record<NodeConfig["type"], NodeConfig[]>> = {};
	Object.values(obj).forEach((c) => {
		if (res[c.type]) res[c.type]?.push(c);
		else res[c.type] = [c];
	});
	return res;
};

export const AddNodeDrawer = ({
	open,
	toggleOpen,
	drawerDirection,
	onSelectNodeType,
}: {
	drawerDirection: "vertical" | "horizontal";
	open: boolean;
	toggleOpen: (bool: boolean) => void;
	onSelectNodeType?: (node: NodeKind) => void;
}) => {
	const groups = groupByType(NODE_TYPE_CONFIG);

	return (
		<Drawer showSwipeHandle swipeDirection={drawerDirection === "horizontal" ? "left" : "down"} open={open} onOpenChange={toggleOpen}>
			<DrawerContent className="w-60 max-[30rem]:w-auto max-[30rem]:max-h-[70vh] [&_[data-slot=drawer-content]]:max-h-full">
				<div className="px-4 sm:px-7 py-6 grid grid-rows-[auto_auto_1fr] max-h-full gap-4 min-h-0">
					<div className="flex flex-col gap-1 w-full">
						<h3 className="text-dark text-lg tracking-widest font-bold font-heading uppercase leading-none">Add a node</h3>
						<p className="text-dark text-xxs font-normal font-sans leading-tight">
							Choose a node, then connect its input and output ports.
						</p>
					</div>
					<form className="relative w-full mb-3">
						<Field>
							<Input
								placeholder="Search"
								className="rounded-3xl pl-7 bg-surface h-9! text-xxs!"
								aria-label="Search workflows"
								name="search-workflows"
							/>
						</Field>
						<Search className="text-subtle-2 absolute left-2 top-3" size={12} strokeWidth={1.5} />
					</form>
					<div className="flex flex-col justify-start max-h-full self-stretch gap-4 no-scrollbar overflow-scroll flex-1 min-h-0">
						{(Object.keys(groups) as NodeConfig["type"][]).map((k: NodeConfig["type"]) => (
							<button className="flex flex-col gap-2 items-start" key={k}>
								<h4 className="text-subtle-1 text-xxs font-semibold font-sans leading-none uppercase">{k}</h4>
								<div className="flex flex-col gap-5 items-start">
									{(groups[k] ?? [])?.map((c) => (
										<NodeOption {...c} key={c.name} onSelectNodeType={onSelectNodeType} />
									))}
								</div>
							</button>
						))}
					</div>
				</div>
			</DrawerContent>
		</Drawer>
	);
};
