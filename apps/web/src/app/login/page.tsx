import { Logomark } from "@/components/logomark";
import { Zap, MoveRight, SlidersHorizontal } from "lucide-react";
import { cn } from "@/lib/utils";
import { LoginFormDrawer, LoginFormSection } from "./LoginForm";

const steps = [
	{
		title: "Trigger",
		icon: Zap,
		bgColor: "bg-surface",
		borderColor: "border-dark",
		iconColor: "text-dark",
	},
	{
		title: "Transform",
		icon: SlidersHorizontal,
		bgColor: "bg-accent",
		borderColor: "border-accent",
		iconColor: "text-light",
	},
	{
		title: "Deliver",
		icon: MoveRight,
		bgColor: "bg-dark",
		borderColor: "border-dark",
		iconColor: "text-light",
	},
];

export default function LoginPage() {
	return (
		<main className="min-h-full h-screen relative bg-subtle-5 grid grid-cols-2 lg:grid-cols-[1fr_auto] items-stretch">
			<div className="absolute inset-0 w-full h-full bg-[url('/tile-background.svg')] bg-contain bg-center z-0" />
			<div className="z-1 gap-5 px-5 col-span-2 md:col-span-1 lg:px-12 py-6 sm:py-12 md:py-16 xl:py-20 flex flex-col justify-center">
				<Logomark />
				<div className="flex flex-col gap-2">
					<div className="text-dark text-balance text-2xl sm:text-3xl lg:text-5xl font-normal font-heading leading-wider">
						Small workflows. Big peace of mind.
					</div>
					<div className="text-subtle-1 text-balance text-xs sm:text-sm lg:text-base font-normal font-sans leading-tight">
						Build a small workflow, run it reliably, and understand exactly what happened.
					</div>
				</div>
				<div className="self-stretch py-5 px-5 relative bg-surface rounded-tl-xs rounded-tr-xs rounded-bl-xl rounded-br-xl shadow-1 md:shadow-4 outline outline-1 outline-offset-[-1px] outline-subtle-6 flex flex-col gap-3">
					<div className="text-subtle-1 text-xs font-bold font-heading leading-tight tracking-widest">
						YOUR NEXT RELIABLE WORKFLOW
					</div>
					<div className="flex justify-center md:px-4 my-8">
						<div className="p-3 relative w-full lg:w-auto lg:min-w-md max-w-md rounded-full border border-subtle-6 flex justify-between items-center">
							<span className="w-[calc(100%-30px)] h-px bg-subtle-3 absolute top-1/2 left-3" />
							{steps.map((step) => (
								<div key={step.title} className="relative">
									<div
										className={cn(
											"size-8 sm:size-10 rounded-full shrink-0 border flex items-center justify-center",
											step.bgColor,
											step.borderColor,
										)}
									>
										<step.icon className={cn("text-xs sm:text-sm", step.iconColor)} size={16} strokeWidth={1.5} />
									</div>
									<p className="text-xs absolute -transform-x-1/2 -bottom-8">{step.title}</p>
								</div>
							))}
						</div>
					</div>
					<span className="w-full h-px bg-subtle-6" />
					<div className="text-subtle-1 text-xs font-normal font-heading uppercase leading-wide">
						Published. Executed. Understood.
					</div>
				</div>
				<div className="w-full relative md:hidden flex flex-col">
					<LoginFormDrawer />
				</div>
			</div>
			<div className="bg-dark/60 z-1 hidden md:flex justify-center items-center px-10 xl:px-20 py-30">
				<div className="relative px-4 py-8 min-w-60 bg-surface rounded-tl-xl rounded-tr-xs rounded-bl-xl rounded-br-xl shadow-4 outline outline-1 outline-offset-[-1px] outline-subtle-6 flex flex-col gap-4">
					<LoginFormSection />
				</div>
			</div>
		</main>
	);
}
