import Link from "next/link";
import { AuthShell } from "@/components/auth/auth-shell";
import { AuthForm } from "@/components/auth/auth-form";

export default function SignupPage() {
  return (
    <AuthShell title="Create your account" description="Start managing your cloud projects with CloudPilot.">
      <AuthForm mode="signup" />
      <p className="mt-7 border-t border-zinc-200 pt-5 text-center text-sm text-zinc-600 dark:border-zinc-800 dark:text-zinc-400">
        Already have an account?{" "}
        <Link href="/login" className="rounded-sm font-semibold text-zinc-900 underline underline-offset-4 transition-colors hover:text-blue-700 focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-blue-600 dark:text-zinc-100 dark:hover:text-blue-300 dark:focus-visible:outline-blue-400">Sign in</Link>
      </p>
    </AuthShell>
  );
}
