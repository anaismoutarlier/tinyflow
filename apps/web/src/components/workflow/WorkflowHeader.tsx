"use client";
import { WorkspaceBreadcrumb } from "../breadcrumb";
import moment from "moment";
import { StatusPill } from "../status";
import { Button } from "../buttons";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import Link from "next/link";
import { useState } from "react";

const menuItems = [
	{
		label: "Editor",
		name: "editor",
		href: "#",
	},
	{
		label: "Run history",
		name: "runHistory",
		href: "/runs",
	},
	{
		label: "Versions",
		name: "versions",
		href: "#",
	},
];

export function WorkflowTabs() {
	const [value, setValue] = useState("editor");
	return (
		<div className="w-fit rounded-3xl bg-white border border-subtle-6">
			<Tabs selectedKey={value}>
				<TabsList className="bg-transparent h-10!">
					{menuItems.map((el) => (
						<TabsTrigger
							id={el.name}
							key={el.name}
							className="pl-4 sm:pl-5 data-selected:bg-subtle-4 self-stretch rounded-2xl before:size-1.5 before:bg-transparent data-selected:before:bg-dark before:rounded-full before:absolute before:left-3 before:top-3"
						>
							<Link
								href={el.href}
								className="flex-1 sm:flex-0 w-full h-full self-stretch px-3 flex items-center justify-center gap-2"
								onClick={() => setValue(el.name)}
							>
								<span className="text-nowrap text-xxs sm:text-xs">{el.label}</span>
							</Link>
						</TabsTrigger>
					))}
				</TabsList>
			</Tabs>
		</div>
	);
}

export function WorkflowHeader({
	projectId,
	projectName,
	name,
	updatedAt,
	status,
	nbNodes,
	version,
}: {
	updatedAt: Date | string;
	name: string;
	projectId: string;
	projectName: string;
	nbNodes: number;
	version: string;
	status: "published" | "draft";
}) {
	const lastUpdatedAt = moment(updatedAt).fromNow();
	return (
		<div className="w-full px-3 sm:px-6 md:px-8 py-5 sm:py-8 md:py-10 mt-14 md:mt-0 flex flex-col justify-start items-start gap-6">
			<WorkspaceBreadcrumb
				items={[
					{ label: "Projects", href: "/workspace" },
					{ label: projectName, href: `/workspace/projects/${projectId}` },
					{ label: name, href: "#" },
				]}
			/>
			<div className="self-stretch w-full inline-flex flex-col sm:flex-row gap-3 sm:justify-between sm:items-center">
				<div className="px-2 sm:px-0 flex flex-col lg:flex-row items-start justify-start lg:items-center gap-2">
					<h1 className="text-dark text-2xl md:text-3xl font-bold font-heading uppercase leading-none tracking-widest text-balance sm:max-w-[150px] lg:max-w-sm">
						{name}
					</h1>
					<div className="flex gap-2 items-center">
						<StatusPill status={status} />
						<div className="justify-start text-subtle-1 text-xxs font-normal font-sans leading-none text-balance">
							Saved {lastUpdatedAt}
						</div>
					</div>
				</div>
				<div className="hidden sm:flex self-stretch justify-start items-center gap-1">
					<Button variant="white">Test Run</Button>
					<Button variant="white">Validate</Button>
					<Button>Publish</Button>
				</div>

				<div className="self-stretch flex flex-col sm:hidden justify-start items-center gap-3">
					<Button className="w-full">Publish</Button>
					<div className="flex items-center gap-1 self-stretch items-stretch">
						<Button variant="white" className="self-stretch flex-1">
							Test Run
						</Button>
						<Button variant="white" className="self-stretch flex-1">
							Validate
						</Button>
					</div>
				</div>
			</div>
			<div className="flex flex-col sm:flex-row self-stretch w-full sm:items-center sm:justify-between gap-3">
				<WorkflowTabs />
				<div className="ml-3 sm:ml-0 sm:text-right text-subtle-1 text-xxs font-normal font-sans leading-none text-balance">
					{status === "published" ? version : `Draft from ${version}`} · {nbNodes} nodes
				</div>
			</div>
		</div>
	);
}
