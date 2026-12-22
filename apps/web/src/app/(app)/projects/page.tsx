import { Breadcrumb, BreadcrumbItem, BreadcrumbLink, BreadcrumbList } from "@/components/ui/breadcrumb";
import { Button } from "@/components/buttons";
import { StatOverview } from "./components/StatOverview";

export default function ProjectsPage() {
	return (
		<div className="w-full flex flex-col gap-6 sm:gap-10 md:gap-12 pt-6">
			<Breadcrumb>
				<BreadcrumbList>
					<BreadcrumbItem>
						<BreadcrumbLink href="#">Workspace</BreadcrumbLink>
					</BreadcrumbItem>

					<BreadcrumbItem>
						<BreadcrumbLink href="#">Projects</BreadcrumbLink>
					</BreadcrumbItem>
				</BreadcrumbList>
			</Breadcrumb>
			<div className="w-full flex-col sm:flex-row flex sm:justify-between gap-3">
				<div className="flex flex-col pl-2 sm:pl-0">
					<h1 className="text-dark text-lg sm:text-2xl md:text-3xl xl:text-5xl font-bold font-heading uppercase leading-tight tracking-widest">
						Your automation, organized.
					</h1>
					<p className="text-subtle-1 text-xs md:text-sm xl:text-base font-normal font-sans">
						Create a project. Connect a few nodes. Let the work flow.
					</p>
				</div>
				<Button>+ New Project</Button>
			</div>
			<StatOverview nbProjects={3} nbWorkflows={50} percentSuccess={98.6} nbRuns={248} />
		</div>
	);
}
