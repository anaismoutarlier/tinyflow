import { Folder, Clock1, Key } from "lucide-react";

export const menuItems = [
	{
		name: "projects",
		label: "Projects",
		href: "/workspace",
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
