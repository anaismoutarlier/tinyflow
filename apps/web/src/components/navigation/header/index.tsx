import { User } from "lucide-react";
import { Logomark } from "../../logomark";

export function Header() {
	return (
		<div className="z-1 flex md:hidden h-auto w-full fixed top-0 left-0 items-center justify-between bg-panel-surface p-4">
			<Logomark size="small" />
			<div className="flex items-center gap-2">
				<div className="size-6 shrink-0 rounded-full border border-accent flex items-center justify-center">
					<User className="text-accent" size={10} />
				</div>
				<span className="text-xs hidden sm:block">anaismoutarlier</span>
			</div>
		</div>
	);
}
