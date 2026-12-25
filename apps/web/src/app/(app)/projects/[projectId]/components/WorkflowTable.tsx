import { TableHead, TableHeader, Table, TableRow, TableCell, TableBody } from "@/components/ui/table";
import { StatusPill } from "@/components/status";
import moment from "moment";

export type Workflow = {
	id: string;
	name: string;
	description?: string;
	successRate?: number | null | undefined;
	version: string | null;
	lastRun?: Date | null | undefined;
	status: "published" | "draft";
};

const headers: { label: string; key: keyof Workflow }[] = [
	{ label: "Workflow", key: "name" },
	{ label: "Status", key: "status" },
	{ label: "Version", key: "version" },
	{ label: "Last Run", key: "lastRun" },
	{ label: "Success Rate", key: "successRate" },
];

const renderTableCell = (header: keyof Workflow, item: Workflow) => {
	switch (header) {
		case "name":
			return (
				<>
					<div className="text-dark text-xs font-semibold font-sans leading-tight">{item.name}</div>
					<span className="text-dark text-xs font-normal font-sans leading-tight">{item.description}</span>
				</>
			);
		case "status":
			return <StatusPill status={item.status} />;
		case "lastRun":
			return item.lastRun ? moment(item.lastRun).fromNow() : "Not run yet";
		case "successRate":
			return !item.successRate ? "-" : `${item.successRate}%`;
		default:
			return item[header] || "-";
	}
};

export function WorkflowTable({ workflows }: { workflows: Workflow[] }) {
	return (
		<Table>
			<TableHeader>
				{headers.map((h) => (
					<TableHead key={h.key}>{h.label}</TableHead>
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
