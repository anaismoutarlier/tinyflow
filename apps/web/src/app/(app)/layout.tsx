import { SidebarProvider } from "@/components/ui/sidebar";
import { AppSidebar, Header, BottomNav } from "@/components/navigation";

export default function AppLayout({ children }: LayoutProps<"/">) {
	return (
		<SidebarProvider>
			<AppSidebar />
			<Header />
			<main className="w-full relative py-6 px-8 gap-2 pt-20 md:pt-6">{children}</main>
			<BottomNav />
		</SidebarProvider>
	);
}
