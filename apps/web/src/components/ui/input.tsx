"use client";

import * as React from "react";
import { cn } from "cn";
import { composeRenderProps, Input as InputPrimitive } from "react-aria-components";

function Input({ className, type, ...props }: React.ComponentProps<typeof InputPrimitive>) {
	return (
		<InputPrimitive
			type={type}
			data-slot="input"
			className={composeRenderProps(className, (className) =>
				cn(
					"w-full min-w-0 rounded-[6px] border border-subtle-3 bg-surface px-4 py-2 text-sm text-dark transition-colors outline-none file:inline-flex file:h-6 file:border-0 file:bg-transparent file:text-xs/relaxed file:font-medium file:text-dark placeholder:text-subtle-3 focus-visible:border-ring focus-visible:ring-1 focus-visible:ring-ring disabled:bg-subtle-6 disabled:pointer-events-none disabled:cursor-not-allowed disabled:opacity-50 aria-invalid:border-destructive aria-invalid:ring-2 aria-invalid:ring-destructive/20 md:text-xs/relaxed dark:bg-input/30 dark:aria-invalid:border-destructive/50 dark:aria-invalid:ring-destructive/40",
					className,
				),
			)}
			{...props}
		/>
	);
}

export { Input };
