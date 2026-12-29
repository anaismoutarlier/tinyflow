"use client";

import { Field, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Checkbox } from "@/components/ui/checkbox";
import { Button } from "@/components/buttons";
import { Drawer, DrawerTrigger, DrawerContent } from "@/components/ui/drawer";

const fields = [
	{
		name: "username",
		title: "Username",
		type: "text",
	},
	{
		name: "password",
		title: "Password",
		type: "password",
	},
];

export function LoginForm() {
	return (
		<form className="flex flex-col gap-2" onSubmit={(e) => e.preventDefault()}>
			{fields.map((field) => (
				<Field key={field.name}>
					<FieldLabel>{field.title}</FieldLabel>
					<Input type={field.type} />
				</Field>
			))}
			<Field orientation="horizontal" className="py-3 gap-2">
				<Checkbox id="remember-me" name="remember-me" />
				<FieldLabel htmlFor="remember-me" className="font-normal font-sans text-xxs normal-case">
					Remember me
				</FieldLabel>
			</Field>
			<Button>Sign In</Button>
		</form>
	);
}

export const LoginFormSection = () => {
	return (
		<>
			<div>
				<h1 className="text-dark text-2xl font-normal font-heading uppercase leading-none tracking-widest">Welcome back</h1>
				<p className="text-subtle-1 text-sm font-normal font-sans">Sign in to your TinyFlow workspace.</p>
			</div>
			<LoginForm />
			<span className="w-full h-px bg-subtle-6" />
			<span className="text-subtle-1 text-xs font-normal font-sans leading-tight">
				A quiet place to build dependable automations.
				<br />
				Your credentials stay encrypted and private.
			</span>
		</>
	);
};

export const LoginFormDrawer = () => {
	return (
		<Drawer showSwipeHandle>
			<DrawerTrigger render={<Button>Sign In</Button>}>Open</DrawerTrigger>
			<DrawerContent>
				<div className="px-4 sm:px-7 max-w-md mx-auto py-6 flex flex-col gap-5">
					<LoginFormSection />
				</div>
			</DrawerContent>
		</Drawer>
	);
};
