import { Breadcrumb, BreadcrumbList, BreadcrumbItem, BreadcrumbLink } from "../ui/breadcrumb";

export function WorkspaceBreadcrumb({ items }: { items: { label: string; href: string }[] }) {
	return (
		<Breadcrumb>
			<BreadcrumbList className="gap-y-0 gap-x-1.5">
				{items.map((i) => {
					return (
						<BreadcrumbItem key={i.label}>
							<BreadcrumbLink href={i.href}>{i.label}</BreadcrumbLink>
						</BreadcrumbItem>
					);
				})}
			</BreadcrumbList>
		</Breadcrumb>
	);
}
