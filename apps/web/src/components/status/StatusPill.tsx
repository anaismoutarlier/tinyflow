import { cn } from "cn";

export function StatusPill({ status }: { status: "published" | "draft" }) {
	const isDraft = status === "draft";
	return (
		<div className="py-2 px-3 relative flex gap-2 items-center bg-subtle-5 rounded-2xl outline outline-1 outline-offset-[-1px] outline-subtle-6/50 w-fit">
			<div
				className={cn(
					"size-2 rounded-full relative -top-[1px]",
					isDraft ? "bg-surface border border-subtle-1" : "bg-status-success",
				)}
			/>
			<span className="text-dark text-xxs font-medium font-sans leading-none">{isDraft ? "Draft" : "Published"}</span>
		</div>
	);
}
