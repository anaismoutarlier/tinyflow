import { Button } from "@/components/buttons";
import { Input } from "@/components/ui/input";
import { Field, FieldContent, FieldDescription, FieldError, FieldGroup, FieldLabel } from "@/components/ui/field";

export default function MainPage() {
	return (
		<div className="space-y-8 p-8">
			<section className="space-y-4">
				<h2 className="text-lg font-semibold">Button States</h2>
				<div className="space-y-2">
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
			</section>

			<section className="space-y-4">
				<h2 className="text-lg font-semibold">Input Field States</h2>
				<FieldGroup>
					{/* Normal Input */}
					<Field>
						<FieldLabel>Email Address</FieldLabel>
						<FieldContent>
							<Input type="email" placeholder="user@example.com" defaultValue="john.doe@example.com" />
							<FieldDescription>Enter your email address</FieldDescription>
						</FieldContent>
					</Field>

					{/* Disabled Input */}
					<Field>
						<FieldLabel>Disabled Field</FieldLabel>
						<FieldContent>
							<Input disabled type="text" placeholder="This field is disabled" defaultValue="Cannot edit this" />
							<FieldDescription>This field is disabled</FieldDescription>
						</FieldContent>
					</Field>

					{/* Empty with Placeholder */}
					<Field>
						<FieldLabel>Username</FieldLabel>
						<FieldContent>
							<Input type="text" placeholder="Enter your username" />
							<FieldDescription>Choose a unique username for your account</FieldDescription>
						</FieldContent>
					</Field>

					{/* Empty without Placeholder */}
					<Field>
						<FieldLabel>Full Name</FieldLabel>
						<FieldContent>
							<Input type="text" />
							<FieldDescription>Your full name as it appears on official documents</FieldDescription>
						</FieldContent>
					</Field>

					{/* Errored Input */}
					<Field>
						<FieldLabel>Password</FieldLabel>
						<FieldContent>
							<Input type="password" placeholder="Enter a strong password" aria-invalid={true} defaultValue="123" />
							<FieldDescription>Must be at least 8 characters</FieldDescription>
							<FieldError>Password is too weak. Use uppercase, lowercase, numbers, and symbols.</FieldError>
						</FieldContent>
					</Field>

					{/* Errored Input with Multiple Errors */}
					<Field>
						<FieldLabel>Phone Number</FieldLabel>
						<FieldContent>
							<Input type="tel" placeholder="(555) 000-0000" aria-invalid={true} defaultValue="123" />
							<FieldDescription>Include country code and area code</FieldDescription>
							<FieldError errors={[{ message: "Invalid format" }, { message: "Number is too short" }]} />
						</FieldContent>
					</Field>

					{/* Text Area Style Input */}
					<Field>
						<FieldLabel>Message</FieldLabel>
						<FieldContent>
							<Input type="text" placeholder="Write your message here..." />
							<FieldDescription>Maximum 500 characters</FieldDescription>
						</FieldContent>
					</Field>
				</FieldGroup>
			</section>
		</div>
	);
}
