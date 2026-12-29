import { Button } from "@/components/buttons";
import { StatOverview } from "../../../components/workspace/StatOverview";
import { ProjectCard } from "../../../components/workspace/ProjectCard";
import { RecentActivityTable } from "../../../components/workspace/RecentActivityTable";
import { WorkspaceBreadcrumb } from "@/components/breadcrumb";

export default function WorkspacePage() {
	return (
		<main className="isolate z-0 w-full max-w-full relative px-12 gap-2 py-20 md:py-6 flex flex-col relative gap-4 sm:gap-6 md:gap-8 lg:gap-12">
			<div className="fixed inset-0 w-[calc(100vw*2)] sm:w-screen h-screen bg-[url('/tile-background.svg')] bg-contain bg-center z-0 -rotate-30 bg-no-repeat" />
			<div className="w-full max-w-full flex flex-col relative gap-4 sm:gap-6 md:gap-8 z-1">
				<WorkspaceBreadcrumb items={[{ label: "Workspace", href: "#" }]} />
				<div className="w-full flex-col sm:flex-row flex sm:justify-between gap-3">
					<div className="flex flex-col pl-2 sm:pl-0">
						<h1 className="text-dark text-lg sm:text-2xl md:text-3xl xl:text-5xl font-bold font-heading uppercase leading-tight tracking-widest">
							Your automation, organized.
						</h1>
						<p className="text-subtle-1 text-xs md:text-sm xl:text-base font-normal font-sans">
							Create a project. Connect a few nodes. Let the work flow.
						</p>
					</div>
					<Button size="compact">+ New Project</Button>
				</div>
				<StatOverview nbProjects={3} nbWorkflows={50} percentSuccess={98.6} nbRuns={248} />
				<div className="flex flex-col max-w-full" id="projects">
					<h2 className="font-sans font-bold font-xl">Projects</h2>
					<div className="flex max-w-full w-full sm:pr-3 flex-col sm:flex-row sm:overflow-scroll py-3 items-center gap-3 sm:gap-5 no-scrollbar">
						<ProjectCard title="Customer operations" nbWorkflows={5} id="1" lastUpdated={new Date()} />
						<ProjectCard title="Customer operations" nbWorkflows={5} id="2" lastUpdated={new Date()} />
						<ProjectCard title="Customer operations" nbWorkflows={5} id="3" lastUpdated={new Date()} />
						{/* <ProjectCard />
				<ProjectCard /> */}
					</div>
				</div>
				<RecentActivityTable />
			</div>
		</main>
	);
}
