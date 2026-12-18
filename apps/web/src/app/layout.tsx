import "./globals.css";
import type { Metadata } from "next";

export const metadata: Metadata = {
	title: "tinyflow",
	description: "Build a small workflow, run it reliably, and understand exactly what happened.",
};

export default function RootLayout({ children }: LayoutProps<"/">) {
	<html lang="en" className={`h-full w-screen overflow-hidden antialiased bg-surface`}>
		<body className="min-h-screen w-full flex flex-col bg-[url('/dot-matrix.svg')] bg-repeat">{children}</body>
	</html>;
}
