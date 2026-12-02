"use client";

import { Eye, EyeOff, LoaderCircle } from "lucide-react";
import { useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { GitHubIcon } from "@/components/shared/github-icon";
import { API_BASE } from "@/lib/api";

const inputClasses = "block h-11 w-full rounded-lg border border-zinc-300 bg-white px-3 text-base text-zinc-950 outline-none transition-[border-color,box-shadow] placeholder:text-zinc-500 focus:border-blue-600 focus:ring-2 focus:ring-blue-500/30 sm:text-sm dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-50 dark:placeholder:text-zinc-400 dark:focus:border-blue-400";
const focusClasses = "outline-none focus-visible:ring-2 focus-visible:ring-blue-600 focus-visible:ring-offset-2 focus-visible:ring-offset-white dark:focus-visible:ring-blue-400 dark:focus-visible:ring-offset-zinc-950";

export function AuthForm({ mode }: { mode: "login" | "signup" }) {
  const router = useRouter();
  const [visible, setVisible] = useState(false);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [success, setSuccess] = useState("");
  const [strength, setStrength] = useState(0);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(""); setSuccess("");
    setLoading(true);
    const form = new FormData(event.currentTarget);
    const email = String(form.get("email") ?? "");
    const name = String(form.get("name") ?? "").trim();
    const password = String(form.get("password") ?? "");
    const confirmPassword = String(form.get("confirmPassword") ?? "");
    if (!email.includes("@") || (mode === "signup" && (!name || password.length < 12 || !/[a-z]/.test(password) || !/[A-Z]/.test(password) || !/[0-9]/.test(password)))) {
      setError(mode === "signup" ? "Enter your name and a valid email address. Use at least 12 characters for your password, including uppercase and lowercase letters and a number." : "Enter a valid email address and your password.");
      setLoading(false);
      return;
    }
    if (mode === "signup" && password !== confirmPassword) { setError("Passwords do not match."); setLoading(false); return; }
    try {
      const response = await fetch(`${API_BASE}/auth/${mode === "signup" ? "register" : "login"}`, {
        method: "POST", headers: { "Content-Type": "application/json" }, credentials: "include",
        body: JSON.stringify(mode === "signup" ? { name, email, password } : { email, password }),
      });
      const payload = await response.json() as { error?: { message?: string }; data?: { emailVerification?: { message?: string } } };
      if (!response.ok) throw new Error(payload.error?.message ?? (mode === "login" ? "We couldn’t sign you in. Try again." : "We couldn’t create your account. Try again."));
      if (mode === "signup") {
        setSuccess("Account created. Email verification is not configured, so no verification email was sent. Redirecting to your dashboard…");
        setLoading(false);
        window.setTimeout(() => router.replace("/dashboard"), 2200);
      } else {
        router.replace("/dashboard");
      }
    } catch (cause) {
      setError(cause instanceof Error && !(cause instanceof TypeError || cause instanceof SyntaxError)
        ? cause.message : "We couldn’t reach CloudPilot. Try again.");
      setLoading(false);
    }
  }

  return (
    <div className="mt-8">
      <button
        type="button"
        suppressHydrationWarning
        onClick={() => {
          setError("");
          window.open(`${API_BASE}/auth/github/start`, "_self");
        }}
        className={`flex h-11 w-full cursor-pointer items-center justify-center gap-2.5 rounded-lg border border-zinc-300 text-sm font-semibold text-zinc-900 transition-colors hover:border-zinc-400 hover:bg-zinc-100 dark:border-zinc-700 dark:text-zinc-100 dark:hover:border-zinc-500 dark:hover:bg-zinc-900 ${focusClasses}`}
      >
        <GitHubIcon /> Continue with GitHub
      </button>
      <div className="my-6 flex items-center gap-3 text-xs font-medium text-zinc-600 dark:text-zinc-400">
        <span className="h-px flex-1 bg-zinc-200 dark:bg-zinc-800" aria-hidden="true" /> or continue with email <span className="h-px flex-1 bg-zinc-200 dark:bg-zinc-800" aria-hidden="true" />
      </div>
      <form onSubmit={submit} noValidate aria-busy={loading} className="space-y-4">
        {mode === "signup" && (
          <label className="block space-y-1.5 text-sm font-medium">
            Full name
            <input required suppressHydrationWarning name="name" autoComplete="name" className={inputClasses} placeholder="Jane Developer" />
          </label>
        )}
        <label className="block space-y-1.5 text-sm font-medium">
          Email
          <input required suppressHydrationWarning name="email" type="email" autoComplete="email" className={inputClasses} placeholder="you@example.com" />
        </label>
        <div className="space-y-1.5 text-sm font-medium">
          <label htmlFor="auth-password" className="block">Password</label>
          <div className="relative">
            <input required suppressHydrationWarning id="auth-password" name="password" onChange={(event) => {
              const value = event.target.value;
              setStrength([value.length >= 12, /[a-z]/.test(value), /[A-Z]/.test(value), /[0-9]/.test(value), /[^A-Za-z0-9]/.test(value)].filter(Boolean).length);
            }} minLength={mode === "signup" ? 12 : 1} maxLength={128} type={visible ? "text" : "password"} autoComplete={mode === "login" ? "current-password" : "new-password"} className={`${inputClasses} pr-12`} placeholder={mode === "signup" ? "At least 12 characters" : "Your password"} aria-describedby={mode === "signup" ? "auth-password-hint" : undefined} />
            <button suppressHydrationWarning type="button" onClick={() => setVisible((value) => !value)} aria-label={visible ? "Hide password" : "Show password"} aria-controls={mode === "signup" ? "auth-password auth-confirm-password" : "auth-password"} className={`absolute inset-y-1 right-1 grid w-9 cursor-pointer place-items-center rounded-md text-zinc-600 transition-colors hover:bg-zinc-100 hover:text-zinc-950 dark:text-zinc-400 dark:hover:bg-zinc-800 dark:hover:text-white ${focusClasses}`}>
              {visible ? <EyeOff className="size-4" aria-hidden="true" /> : <Eye className="size-4" aria-hidden="true" />}
            </button>
          </div>
        </div>
        {mode === "signup" && <>
          <div className="-mt-1 space-y-2">
            <div className="flex gap-1" role="meter" aria-label="Password strength" aria-valuemin={0} aria-valuemax={5} aria-valuenow={strength}>
              {[1, 2, 3, 4, 5].map((level) => <span key={level} className={`h-1 flex-1 rounded-full ${level <= strength ? "bg-blue-600 dark:bg-blue-400" : "bg-zinc-200 dark:bg-zinc-800"}`} />)}
            </div>
            <p id="auth-password-hint" className="text-xs leading-relaxed text-zinc-600 dark:text-zinc-400">Use 12 or more characters with uppercase and lowercase letters and a number.</p>
          </div>
          <label className="block space-y-1.5 text-sm font-medium">
            Confirm password
            <input required id="auth-confirm-password" name="confirmPassword" type={visible ? "text" : "password"} autoComplete="new-password" className={inputClasses} placeholder="Re-enter your password" />
          </label>
        </>}
        {error && <p role="alert" className="rounded-lg border border-red-200 bg-red-50 px-3 py-2.5 text-sm text-red-800 dark:border-red-900 dark:bg-red-950/30 dark:text-red-300">{error}</p>}
        {success && <p role="status" className="rounded-lg border border-blue-200 bg-blue-50 px-3 py-2 text-xs text-blue-800 dark:border-blue-900 dark:bg-blue-950/30 dark:text-blue-300">{success}</p>}
        <button suppressHydrationWarning type="submit" disabled={loading} className={`flex h-11 w-full cursor-pointer items-center justify-center gap-2 rounded-lg bg-zinc-950 text-sm font-semibold text-white transition-colors hover:bg-zinc-800 disabled:cursor-wait disabled:opacity-65 dark:bg-zinc-100 dark:text-zinc-950 dark:hover:bg-zinc-300 ${focusClasses}`}>
          {loading && <LoaderCircle className="size-4 motion-safe:animate-spin" aria-hidden="true" />}
          {mode === "login" ? (loading ? "Signing in…" : "Sign in") : (loading ? "Creating account…" : "Create account")}
        </button>
      </form>
    </div>
  );
}
