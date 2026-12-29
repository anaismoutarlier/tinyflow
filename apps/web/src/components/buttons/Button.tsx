import { ComponentProps } from "react";
import { cn } from "@/lib/utils";
import { type LucideIcon } from "lucide-react";

const VARIANT_STYLES = {
	red: "[--button-bg:var(--accent)] bg-accent outline-light text-light",
	black: "[--button-bg:var(--dark)] bg-dark outline-light text-light",
	white: "[--button-bg:var(--light)] bg-light text-dark",
};

export function Button({
	variant = "red",
	raised = true,
	icon,
	iconPosition = "after",
	children,
	className,
	size = "regular",
	...props
}: {
	variant?: "red" | "black" | "white";
	raised?: boolean;
	icon?: LucideIcon;
	iconPosition?: "before" | "after";
	size?: "compact" | "regular";
} & ComponentProps<"button">) {
	const Icon = icon;
	return (
		<button
			className={cn(
				"mx-[3px] mb-[3px] rounded-[30px] outline outline-[0.50px] outline-offset-[-0.50px] inline-flex justify-center items-center gap-2 enabled:cursor-pointer overflow-hidden font-heading uppercase font-normal disabled:bg-[color-mix(in_oklab,var(--subtle-6)_40%,var(--light))] disabled:text-dark tracking-wide text-nowrap disabled:outline-transparent",
				raised
					? "transition-shadow duration-200 disabled:shadow-emphasis shadow-2 enabled:focus:animate-shadow-reset active:animate-none enabled:active:shadow-none enabled:hover:shadow-1"
					: "enabled:hover:shadow-emphasis enabled:hover:bg-[color-mix(in_oklab,var(--button-bg)_90%,var(--light))]",
				size === "compact" ? "h-8 px-4 text-xs" : "h-10 px-6 min-w-30 text-sm",
				VARIANT_STYLES[variant],
				className,
			)}
			tabIndex={0}
			{...props}
		>
			{Icon && iconPosition === "before" && <Icon />}
			<span>{children}</span>
			{Icon && iconPosition === "after" && <Icon />}
		</button>
	);
}
