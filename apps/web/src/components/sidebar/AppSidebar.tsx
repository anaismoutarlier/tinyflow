"use client";

import {
	Sidebar,
	SidebarMenuItem,
	SidebarMenuButton,
	SidebarContent,
	SidebarFooter,
	SidebarGroup,
	SidebarHeader,
} from "@/components/ui/sidebar";
import Image from "next/image";
import { Folder, Clock1, Key } from "lucide-react";
import { usePathname } from "next/navigation";
const menuItems = [
	{
		name: "projects",
		label: "Projects",
		href: "/",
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
	console.log(pathname);
	return (
		<Sidebar collapsible="icon" className="bg-panel-surface">
			<SidebarHeader>
				<div className="flex items-center gap-2">
					<SidebarMenuItem>
						<SidebarMenuButton href="/">
							<Image width={30} height={30} src="/logo.svg" alt="" />
							<div className="justify-start text-dark text-2xl font-bold font-heading leading-8 tracking-widest">
								tinyflow
							</div>
						</SidebarMenuButton>
					</SidebarMenuItem>
				</div>
			</SidebarHeader>
			<SidebarContent>
				<SidebarGroup className="gap-2 sm:pt-8">
					{menuItems.map((el) => (
						<SidebarMenuButton href={el.href} key={el.name} isActive={pathname === el.href}>
							<el.icon size={16} />
							{el.label}
						</SidebarMenuButton>
					))}
				</SidebarGroup>
			</SidebarContent>
			<SidebarFooter />
		</Sidebar>
	);
}
