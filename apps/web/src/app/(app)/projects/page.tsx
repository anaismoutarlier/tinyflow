import { Breadcrumb, BreadcrumbItem, BreadcrumbLink, BreadcrumbList } from "@/components/ui/breadcrumb";
import { Button } from "@/components/buttons";
import { StatOverview } from "./components/StatOverview";
import { ProjectCard } from "./components/ProjectCard";
import { RecentActivityTable } from "./components/RecentActivityTable";

export default function ProjectsPage() {
	return (
		<div className="w-full relative self-stretch max-w-full flex flex-col gap-6 sm:gap-10 md:gap-12 pt-6">
			<div className="fixed inset-0 w-[calc(100vw*2)] sm:w-screen h-screen bg-[url('/tile-background.svg')] bg-contain bg-center z-0 -rotate-30 bg-no-repeat" />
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
			<div className="flex flex-col max-w-full">
				<h2 className="font-sans font-bold font-xl">Projects</h2>
				<div className="flex max-w-full w-full sm:pr-3 flex-col sm:flex-row sm:overflow-scroll py-3 items-center gap-3 sm:gap-5 no-scrollbar">
					<ProjectCard title="Customer operations" nbWorkflows={5} lastUpdated={new Date()} />
					<ProjectCard title="Customer operations" nbWorkflows={5} lastUpdated={new Date()} />
					<ProjectCard title="Customer operations" nbWorkflows={5} lastUpdated={new Date()} />
					{/* <ProjectCard />
				<ProjectCard /> */}
				</div>
			</div>
			<RecentActivityTable />
		</div>
	);
}
