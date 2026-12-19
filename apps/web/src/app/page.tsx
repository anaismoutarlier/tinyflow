import { Button } from "@/components/buttons";

export default function MainPage() {
	return (
		<div>
			<Button>Click me</Button>
			<Button variant="black">Click me</Button>
			<Button variant="white">Click me</Button>
			<Button raised={false}>Click me</Button>
			<Button raised={false} variant="black">
				Click me
			</Button>
			<Button raised={false} variant="white">
				Click me
			</Button>
			<Button disabled>Click me</Button>
			<Button variant="black" disabled>
				Click me
			</Button>
			<Button variant="white" disabled>
				Click me
			</Button>
			<Button raised={false} disabled>
				Click me
			</Button>
			<Button raised={false} variant="black" disabled>
				Click me
			</Button>
			<Button raised={false} variant="white" disabled>
				Click me
			</Button>
		</div>
	);
}
