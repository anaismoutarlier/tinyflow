import { SidebarProvider } from "@/components/ui/sidebar";
import { AppSidebar, Header, BottomNav } from "@/components/navigation";

export default function AppLayout({ children }: LayoutProps<"/">) {
	return (
		<SidebarProvider>
			<AppSidebar />
			<Header />
			<main className="isolate z-0 w-full max-w-full relative px-8 gap-2 py-20 md:py-6">{children}</main>
			<BottomNav />
		</SidebarProvider>
	);
}
