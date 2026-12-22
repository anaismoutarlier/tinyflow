"use client";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { menuItems } from "../root-nav";
import Link from "next/link";
import { useState } from "react";

export function BottomNav() {
	const [value, setValue] = useState(menuItems[0].name);
	return (
		<footer className="z-1 flex md:hidden fixed bottom-0 left-0 bg-panel-surface w-full p-2">
			<Tabs className="w-full" selectedKey={value}>
				<TabsList className="w-full">
					{menuItems.map((el) => (
						<TabsTrigger id={el.name} key={el.name}>
							<Link
								href={el.href}
								className="w-full h-full self-stretch flex items-center justify-center gap-2"
								onClick={() => setValue(el.name)}
							>
								<el.icon size={16} />
								<span className="text-nowrap hidden sm:block">{el.label}</span>
							</Link>
						</TabsTrigger>
					))}
				</TabsList>
			</Tabs>
		</footer>
	);
}
