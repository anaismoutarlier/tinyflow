import Image from "next/image";

export function Logomark() {
	return (
		<div className="flex gap-2 items-center">
			<Image width={32} height={32} src="/logo.svg" alt="" className="shrink-0" />
			<span className="justify-start text-dark text-xl md:text-2xl md:text-3xl font-bold font-heading leading-none tracking-widest group-data-[collapsible=icon]:hidden">
				tinyflow
			</span>
		</div>
	);
}
