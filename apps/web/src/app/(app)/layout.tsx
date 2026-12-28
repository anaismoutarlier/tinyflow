import { SidebarProvider } from "@/components/ui/sidebar";
import { AppSidebar, Header, BottomNav } from "@/components/navigation";
import { Suspense } from "react";

export default function AppLayout({ children }: LayoutProps<"/">) {
	return (
		<SidebarProvider>
			<Suspense fallback={null}>
				<AppSidebar />
			</Suspense>
			<Header />
			{children}
			<BottomNav />
		</SidebarProvider>
	);
}
