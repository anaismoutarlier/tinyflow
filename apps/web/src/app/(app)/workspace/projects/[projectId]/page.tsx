import { WorkspaceBreadcrumb } from "@/components/breadcrumb";
import { Button } from "@/components/buttons";
import { Field } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Info, Search } from "lucide-react";
import moment from "moment";
import { WorkflowTable, type Workflow } from "../../../../../components/workspace/WorkflowTable";

const statuses = [
	{ label: "Published", value: "published" },
	{ label: "Draft", value: "draft" },
];

export default function ProjectPage() {
	const project = { title: "Customer operations", description: "Triage requests and keep customer data moving." };
	const workflows: Workflow[] = [
		{
			id: "1",
			name: "Webhook triage",
			status: "published",
			version: "v3",
			lastRun: moment().subtract(12, "minutes").toDate(),
			successRate: 99.2,
			description: "Routes incoming requests by priority",
			project: {
				id: "1",
			},
			active: false,
		},
		{
			id: "2",
			name: "Daily digest",
			status: "published",
			version: "v2",
			lastRun: moment().subtract(38, "minutes").toDate(),
			successRate: 100,
			project: {
				id: "1",
			},
			active: true,
		},
		{
			id: "3",
			name: "Data sync",
			status: "published",
			version: "v5",
			lastRun: moment().subtract(2, "hours").toDate(),
			successRate: 96.8,
			project: {
				id: "1",
			},
			active: true,
		},
		{
			id: "4",
			name: "Priority follow-up",
			status: "draft",
			version: null,
			project: {
				id: "1",
			},
		},
		{
			id: "5",
			name: "Customer enrichment",
			status: "draft",
			version: null,
			project: {
				id: "1",
			},
		},
	];

	return (
		<main className="isolate z-0 w-full max-w-full relative px-8 gap-2 pb-20 pt-20 md:pb-6 md:pt-12 flex flex-col gap-6 sm:gap-10 md:gap-12">
			<WorkspaceBreadcrumb
				items={[
					{ label: "Workspace", href: "/workspace" },
					{ label: "Projects", href: "/workspace#projects" },
					{ label: project.title, href: "#" },
				]}
			/>
			<div className="w-full flex-col sm:flex-row flex sm:justify-between gap-3">
				<div className="flex flex-col pl-2 sm:pl-0">
					<h1 className="text-dark text-lg sm:text-2xl md:text-3xl xl:text-5xl font-bold font-heading uppercase leading-tight tracking-widest">
						{project.title}
					</h1>
					<p className="text-subtle-1 text-xs md:text-sm xl:text-base font-normal font-sans">{project.description}</p>
					<div className="flex gap-2 items-center mt-3">
						<div className="px-3 py-2 bg-accent rounded-2xl outline outline-1 outline-offset-[-1px] outline-light inline-flex text-xxs justify-center items-center gap-2.5 text-light leading-none">
							5 workflows
						</div>
						<div className="justify-start text-subtle-1 text-xxs font-normal font-sans leading-none text-balance">
							Last updated 12 minutes ago
						</div>
					</div>
				</div>
				<Button size="compact">+ New Workflow</Button>
			</div>
			<div className="w-full flex flex-col gap-3">
				<div className="w-full flex justify-between sm:items-center flex-col sm:flex-row">
					<h2 className="font-sans font-bold font-xl pl-1.5 sm:pl-0">Workflows</h2>
					<form className="flex gap-2 flex-col sm:flex-row">
						<div className="relative w-full">
							<Field>
								<Input
									placeholder="Search"
									className="rounded-3xl pl-7 bg-surface h-9! text-xxs!"
									aria-label="Search workflows"
									name="search-workflows"
								/>
							</Field>
							<Search className="text-subtle-2 absolute left-2 top-3" size={12} strokeWidth={1.5} />
						</div>
						<Field>
							<Select placeholder="All statuses" aria-label="Select workflows by status">
								<SelectTrigger className="rounded-3xl bg-surface h-9! text-xxs">
									<SelectValue />
								</SelectTrigger>
								<SelectContent>
									<SelectGroup>
										{statuses.map((item) => (
											<SelectItem key={item.value} id={item.value} className="text-xxs">
												{item.label}
											</SelectItem>
										))}
									</SelectGroup>
								</SelectContent>
							</Select>
						</Field>
					</form>
				</div>
				<div className="inline-flex justify-start items-center gap-1 relative">
					<Info className="text-subtle-1" size={14} strokeWidth={1.5} />
					<div className="justify-start text-subtle-1 text-xs font-normal font-sans leading-tight">
						Published versions are immutable. Editing a workflow creates a new draft.
					</div>
				</div>
				<WorkflowTable workflows={workflows} />
			</div>
		</main>
	);
}
