import { TableHead, TableHeader, Table, TableRow, TableCell, TableBody } from "@/components/ui/table";
import { StatusPill } from "@/components/status";
import Link from "next/link";
import moment from "moment";
import { Eye, Pause, ArrowUpFromLine, ArrowDownFromLine, Trash, Play, Ellipsis } from "lucide-react";
import { Button } from "../ui/button";
import { Popover, PopoverTrigger } from "../ui/popover";

export type Workflow = {
	id: string;
	name: string;
	description?: string;
	successRate?: number | null | undefined;
	version: string | null;
	lastRun?: Date | null | undefined;
	status: "published" | "draft";
	active?: boolean;
	project: {
		id: string;
	};
};

const headers: { label: string; key: keyof Workflow | "options"; isRowHeader?: boolean }[] = [
	{ label: "Workflow", key: "name", isRowHeader: true },
	{ label: "Status", key: "status" },
	{ label: "Version", key: "version" },
	{ label: "Last Run", key: "lastRun" },
	{ label: "Success Rate", key: "successRate" },
	{ label: "", key: "options" },
];

const darkRedText = "text-[color-mix(in_oklab,var(--accent)_80%,var(--dark))]";
const ICON_SIZE = 14;

const renderTableCell = (header: keyof Workflow | "options", item: Workflow) => {
	const isDraft = item.status === "draft";

	switch (header) {
		case "name":
			return (
				<Link className="flex flex-col" href={`/workspace/projects/${item.project.id}/workflows/${item.id}`}>
					<div className="text-dark text-xs font-semibold font-sans leading-tight">{item.name}</div>
					<span className="text-subtle-1 text-xs font-normal font-sans leading-tight">{item.description}</span>
				</Link>
			);
		case "status":
			return <StatusPill status={item.status} />;
		case "lastRun":
			return item.lastRun ? moment(item.lastRun).fromNow() : "Not run yet";
		case "successRate":
			return !item.successRate ? "-" : `${item.successRate}%`;
		case "options":
			return (
				<PopoverTrigger>
					<Button variant="ghost" className="rounded-full">
						<Ellipsis className="text-dark" size={12} strokeWidth={1.5} />
					</Button>{" "}
					<Popover className="rounded-lg gap-0 w-fit">
						<Button variant="ghost" className="self-stretch px-2.5 py-4 inline-flex justify-start items-center gap-2.5">
							<Eye className="text-dark" size={ICON_SIZE} />
							<span className="text-dark text-xxs font-medium font-sans leading-none">View workflow</span>
						</Button>
						{item.status === "published" && (
							<Button variant="ghost" className="self-stretch px-2.5 py-4 inline-flex justify-start items-center gap-2.5">
								{item.active ? (
									<Pause className="text-dark" size={ICON_SIZE} />
								) : (
									<Play className="text-dark" size={ICON_SIZE} />
								)}
								<span className="text-dark text-xxs font-medium font-sans leading-none">
									{item.active ? "Pause workflow" : "Resume workflow"}
								</span>
							</Button>
						)}
						<Button variant="ghost" className="self-stretch px-2.5 py-4 inline-flex justify-start items-center gap-2.5">
							{isDraft ? (
								<ArrowUpFromLine className="text-dark" size={ICON_SIZE} />
							) : (
								<ArrowDownFromLine className="text-dark" size={ICON_SIZE} />
							)}
							<span className="text-dark text-xxs font-medium font-sans leading-none">
								{isDraft ? "Publish" : "Unpublish"}
							</span>
						</Button>
						<div className="self-stretch h-px bg-subtle-6 my-2" />
						<Button variant="ghost" className="self-stretch px-2.5 py-4 inline-flex justify-start items-center gap-2.5">
							<Trash className={darkRedText} size={ICON_SIZE} />
							<span className={`${darkRedText} text-xxs font-medium font-sans leading-none`}>Delete workflow</span>
						</Button>
					</Popover>
				</PopoverTrigger>
			);
		default:
			return item[header] ? String(item[header]) : "-";
	}
};

export function WorkflowTable({ workflows }: { workflows: Workflow[] }) {
	return (
		<Table>
			<TableHeader>
				{headers.map((h) => (
					<TableHead key={h.key} isRowHeader={h.isRowHeader || false}>
						{h.label}
					</TableHead>
				))}
			</TableHeader>
			<TableBody>
				{workflows.map((w) => {
					return (
						<TableRow key={String(w.id)}>
							{headers.map((h) => {
								return <TableCell key={`${w.id}-${h.key}`}>{renderTableCell(h.key, w)}</TableCell>;
							})}
						</TableRow>
					);
				})}
			</TableBody>
		</Table>
	);
}
