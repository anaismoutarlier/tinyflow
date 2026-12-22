import Image from "next/image";
import { cn } from "cn";

export function Logomark({ size = "large" }: { size?: "small" | "large" }) {
	return (
		<div className="flex gap-2 items-center">
			<Image width={32} height={32} src="/logo.svg" alt="" className={cn("shrink-0", size === "large" ? "size-10" : "size-6")} />
			<span
				className={cn(
					"justify-start text-dark font-bold font-heading leading-none tracking-widest group-data-[collapsible=icon]:hidden",
					size === "large" ? "text-xl md:text-2xl md:text-3xl" : "text-base",
				)}
			>
				tinyflow
			</span>
		</div>
	);
}
