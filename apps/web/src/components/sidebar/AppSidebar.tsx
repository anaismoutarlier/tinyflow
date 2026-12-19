"use client";

import {
	Sidebar,
	SidebarMenuItem,
	SidebarMenuButton,
	SidebarContent,
	SidebarFooter,
	SidebarGroup,
	SidebarHeader,
	SidebarTrigger,
} from "@/components/ui/sidebar";
import Image from "next/image";
import { Folder, Clock1, Key, User } from "lucide-react";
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
	return (
		<Sidebar collapsible="icon" className="bg-panel-surface">
			<SidebarTrigger className="absolute top-2 right-2.5" />

			<SidebarHeader className="mt-6">
				<SidebarMenuItem>
					<SidebarMenuButton href="/">
						<Image width={30} height={30} src="/logo.svg" alt="" />
						<div className="justify-start text-dark text-2xl font-bold font-heading leading-8 tracking-widest">tinyflow</div>
					</SidebarMenuButton>
				</SidebarMenuItem>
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
