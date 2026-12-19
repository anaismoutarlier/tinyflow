import "./globals.css";
import type { Metadata } from "next";
import { Cousine, Courier_Prime } from "next/font/google";

const fontSans = Cousine({
	variable: "--font-sans",
	weight: ["400", "700"],
});

const fontCourier = Courier_Prime({
	variable: "--font-courier",
	weight: ["400", "700"],
});

export const metadata: Metadata = {
	title: "tinyflow",
	description: "Build a small workflow, run it reliably, and understand exactly what happened.",
};

export default function RootLayout({ children }: LayoutProps<"/">) {
	return (
		<html lang="en" className={`h-full w-screen ${fontCourier.variable} ${fontSans.variable} overflow-hidden antialiased`}>
			<body className="min-h-screen w-full flex flex-col">{children}</body>
		</html>
	);
}
