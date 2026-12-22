import { cn } from "cn";
import moment from "moment";

const items = [
	{
		title: "Webhook triage",
		action: "Published version 3",
		date: moment().subtract(12, "minutes").fromNow(),
	},

	{
		title: "Daily digest",
		action: "Run completed in 2.8s",
		date: moment().subtract(38, "minutes").fromNow(),
	},

	{
		title: "Data sync",
		action: "Draft saved",
		date: moment().subtract(2, "hours").fromNow(),
	},
];

export function RecentActivityTable() {
	return (
		<div className="w-full p-6 relative bg-surface rounded-tl-xl rounded-tr-xs rounded-bl-xl rounded-br-xl shadow-1 sm:shadow-3 outline outline-1 outline-offset-[-1px] outline-subtle-6 space-y-3">
			<h2 className="text-dark text-lg font-bold font-heading uppercase leading-none tracking-widest">Recent activity</h2>
			<div className="w-full h-px bg-subtle-6" />
			{items.map((el, i) => (
				<div
					key={el.title}
					className={cn("py-4 px-3 grid grid-cols-2 sm:grid-cols-3", i < items.length - 1 && "border-b border-subtle-6")}
				>
					<div className="flex flex-col gap-1">
						<div className="text-dark font-bold text-base font-heading tracking-wide leading-none">{el.title}</div>
						<div className="sm:hidden text-subtle-1 text-sm font-normal font-sans leading-none">{el.action}</div>
					</div>
					<div className="hidden sm:block text-subtle-1 text-sm font-normal font-sans leading-none">{el.action}</div>
					<div className="text-right justify-start text-subtle-1 text-sm font-normal font-sans leading-none">{el.date}</div>
				</div>
			))}
		</div>
	);
}
