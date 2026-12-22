import { Fragment } from "react/jsx-runtime";

export function StatOverview({
	nbProjects,
	nbWorkflows,
	percentSuccess,
	nbRuns,
}: {
	nbProjects: number | string;
	nbWorkflows: number | string;
	percentSuccess: number | string;
	nbRuns: number | string;
}) {
	const items = [
		{ title: "Projects", value: nbProjects },
		{ title: "Workflows", value: nbWorkflows },
		{ title: "Success Rate", value: `${percentSuccess}%`, subtitle: `Across ${nbRuns} runs this month` },
	];
	return (
		<div className="w-full relative px-5 sm:px-10 md:px-14 lg:px-20 py-6 bg-surface rounded-tl-xs rounded-tr-xl rounded-bl-xl rounded-br-xs shadow-3 outline outline-1 outline-offset-[-1px] outline-subtle-6 flex justify-center">
			<div className="flex justify-between gap-4 sm:max-w-4xl w-full flex-col sm:flex-row">
				{items.map((el, i) => (
					<div key={el.title} className="flex flex-col sm:flex-row gap-8">
						{i > 0 && <div className="h-px w-full sm:w-px sm:h-full bg-subtle-6" />}
						<div className="flex justify-between sm:justify-start flex-row sm:flex-col gap-3">
							<div className="text-subtle-1 text-xs font-bold font-heading uppercase leading-tight tracking-widest">
								{el.title}
							</div>
							<div>
								<div className="text-dark text-right sm:text-left text-2xl md:text-5xl font-bold font-heading leading-10">
									{el.value}
								</div>
								{el.subtitle && (
									<div className="text-right sm:text-left text-subtle-1 text-xs font-normal font-heading leading-none text-balance">
										{el.subtitle}
									</div>
								)}
							</div>
						</div>
					</div>
				))}
			</div>
		</div>
	);
}
