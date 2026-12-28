"use client";

import { Folder, ArrowUpRight } from "lucide-react";
import moment from "moment";
import Link from "next/link";
export function ProjectCard({
	title,
	nbWorkflows,
	lastUpdated,
	id,
}: {
	id: string;
	title: string;
	nbWorkflows: number | string;
	lastUpdated: Date;
}) {
	const fromNow = moment(lastUpdated).fromNow();
	return (
		<Link
			href={`/workspace/projects/${id}`}
			className="self-stretch p-6 relative bg-surface rounded-tl-xl rounded-tr-xs rounded-bl-xl rounded-br-xs shadow-1 md:shadow-3 outline outline-1 outline-offset-[-1px] outline-subtle-6 flex flex-col gap-5"
		>
			<header className="flex gap-3 items-center justify-between gap-8">
				<div className="flex gap-2 items-center">
					<div className="size-8 bg-accent rounded-full flex items-center justify-center shrink-0">
						<Folder className="text-surface" size={12} />
					</div>
					<div className="text-dark text-base font-bold font-heading uppercase leading-none">{title}</div>
				</div>
				<ArrowUpRight className="text-subtle-1" size={14} />
			</header>
			<div className="w-full h-px bg-subtle-6" />
			<footer className="flex justify-between items-center gap-3">
				<div className="text-dark text-xs font-medium font-sans leading-none">{nbWorkflows} workflows</div>
				<div className="text-right justify-start text-subtle-1 text-xs font-normal font-sans leading-none text-balance">
					Updated {fromNow}
				</div>
			</footer>
		</Link>
	);
}
