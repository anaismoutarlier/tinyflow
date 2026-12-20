"use client";

import {
	Sidebar,
	SidebarMenuItem,
	SidebarMenuButton,
	SidebarContent,
	SidebarFooter,
	SidebarGroup,
	SidebarHeader,
	useSidebar,
} from "@/components/ui/sidebar";
import Image from "next/image";
import { Folder, Clock1, Key, User, ChevronRight, ChevronLeft } from "lucide-react";
import { usePathname } from "next/navigation";

export function CustomTrigger() {
	const { toggleSidebar, open } = useSidebar();

	return (
		<button
			onClick={toggleSidebar}
			className="absolute top-2 right-0 rounded-full bg-subtle-6/30 hover:bg-subtle-6 translate-x-1/2 p-2"
		>
			{open ? (
				<ChevronLeft className="text-dark" size={8} strokeWidth={1.5} />
			) : (
				<ChevronRight className="text-dark" size={8} strokeWidth={1.5} />
			)}
		</button>
	);
}

const menuItems = [
	{
		name: "projects",
		label: "Projects",
		href: "/projects",
		icon: Folder,
	},
	{
		name: "run-history",
		label: "Run History",
		href: "/runs",
		icon: Clock1,
	},
	{
		name: "secrets",
		label: "Secrets",
		href: "/secrets",
		icon: Key,
	},
];

export function AppSidebar() {
	const pathname = usePathname();
	return (
		<Sidebar collapsible="icon" className="bg-panel-surface">
			<CustomTrigger />
			<SidebarHeader className="mt-8">
				<SidebarMenuItem>
					<SidebarMenuButton
						href="/"
						className="hover:bg-sidebar! group-data-[collapsible=icon]:py-0! group-data-[collapsible=icon]:px-[3px]! group-data-[collapsible=icon]:gap-0 group-data-[collapsible=icon]:rounded-none"
					>
						<Image width={28} height={28} src="/logo.svg" alt="" className="shrink-0" />
						<div className="justify-start text-dark text-2xl font-bold font-heading leading-8 tracking-widest group-data-[collapsible=icon]:hidden">
							tinyflow
						</div>
					</SidebarMenuButton>
				</SidebarMenuItem>
			</SidebarHeader>
			<SidebarContent>
				<SidebarGroup className="gap-2 sm:pt-4">
					{menuItems.map((el) => (
						<SidebarMenuButton href={el.href} key={el.name} isActive={pathname.startsWith(el.href)}>
							<el.icon size={16} />
							<span className="text-nowrap">{el.label}</span>
						</SidebarMenuButton>
					))}
				</SidebarGroup>
			</SidebarContent>
			<SidebarFooter className="border-t mx-2 px-0 border-accent">
				<SidebarMenuButton className="hover:bg-sidebar! items-center group-data-[collapsible=icon]:p-0! group-data-[collapsible=icon]:pl-1!">
					<div className="size-6 shrink-0 rounded-full border border-accent flex items-center justify-center">
						<User className="text-accent" size={6} strokeWidth={1.3} />
					</div>
					anaismoutarlier
				</SidebarMenuButton>
			</SidebarFooter>
		</Sidebar>
	);
}
