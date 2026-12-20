import { SidebarProvider } from "@/components/ui/sidebar";
import { AppSidebar } from "@/components/sidebar";

export default function AppLayout({ children }: LayoutProps<"/">) {
	return (
		<SidebarProvider>
			<AppSidebar />
			<main className="relative">{children}</main>
		</SidebarProvider>
	);
}
