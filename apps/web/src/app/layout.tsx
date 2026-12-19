import "./globals.css";
import type { Metadata } from "next";
import { Cousine, Courier_Prime } from "next/font/google";
import { cn } from "@/lib/utils";
import { SidebarProvider, SidebarTrigger } from "@/components/ui/sidebar";
import { AppSidebar } from "@/components/sidebar";

const fontSans = Cousine({ weight: ["400", "700"], variable: "--font-sans" });

const fontCourier = Courier_Prime({
	variable: "--font-heading",
	weight: ["400", "700"],
});

export const metadata: Metadata = {
	title: "tinyflow",
	description: "Build a small workflow, run it reliably, and understand exactly what happened.",
};

export default function RootLayout({ children }: LayoutProps<"/">) {
	return (
		<html
			lang="en"
			className={cn("h-full", "w-screen", "overflow-hidden", "antialiased", fontCourier.variable, "font-sans", fontSans.variable)}
		>
			<body className="min-h-screen w-full flex flex-col">
				<SidebarProvider>
					<AppSidebar />
					<main>
						<SidebarTrigger />
						{children}
					</main>
				</SidebarProvider>
			</body>
		</html>
	);
}
