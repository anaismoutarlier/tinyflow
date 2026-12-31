import "./globals.css";
import type { Metadata } from "next";
import { Courier_Prime, Poppins } from "next/font/google";
import { cn } from "@/lib/utils";
import "@xyflow/react/style.css";

const fontSans = Poppins({ weight: ["100", "200", "300", "400", "500", "600", "700", "800", "900"], variable: "--font-sans" });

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
			data-theme="light"
		>
			<body className="min-h-screen w-full flex flex-col">{children}</body>
		</html>
	);
}
