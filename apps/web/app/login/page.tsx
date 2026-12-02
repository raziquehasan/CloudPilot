import Link from "next/link";
import { AuthShell } from "@/components/auth/auth-shell";
import { AuthForm } from "@/components/auth/auth-form";

export default function LoginPage() {
  return (
    <AuthShell title="Welcome back" description="Sign in to your CloudPilot workspace.">
      <AuthForm mode="login" />
      <p className="mt-7 border-t border-zinc-200 pt-5 text-center text-sm text-zinc-600 dark:border-zinc-800 dark:text-zinc-400">
        New to CloudPilot?{" "}
        <Link href="/signup" className="rounded-sm font-semibold text-zinc-900 underline underline-offset-4 transition-colors hover:text-blue-700 focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-blue-600 dark:text-zinc-100 dark:hover:text-blue-300 dark:focus-visible:outline-blue-400">Create an account</Link>
      </p>
    </AuthShell>
  );
}
