"use client";

import { useEffect, useRef, useState } from "react";
import { ArrowUp, Copy, Plus, RotateCcw, Square } from "lucide-react";
import { AssistantFrame, AssistantWelcome } from "@/components/dashboard/assistant-workspace";
import { MessageMarkdown } from "@/components/persona/chat-sdk/message-markdown";
import { Button } from "@/components/ui/button";

const answer = [
  "### Sample deployment analysis\n",
  "**Observed in this demo fixture:** the runtime did not pass its readiness check. The sample log classifier found a port-binding signal.\n\n",
  "**What to check first**\n1. Confirm the app listens on the configured container port.\n2. Compare the health-check path with the route served by the app.\n3. Inspect the stopped container before considering changes.\n\n",
  "```bash\ndocker inspect <container-id>\ndocker logs --tail 50 <container-id>\n```\n\n",
  "These are suggested read-only checks. The preview has no connection to your Docker host or workspace.",
];
const control = "min-w-0 rounded-md border border-border bg-background px-2 py-1.5 text-sm focus-visible:outline-2 focus-visible:outline-ring";

export function AssistantPreview() {
  const [input, setInput] = useState("");
  const [question, setQuestion] = useState("");
  const [output, setOutput] = useState("");
  const [active, setActive] = useState(false);
  const [copied, setCopied] = useState(false);
  const [project, setProject] = useState("sample");
  const [deployment, setDeployment] = useState("sample");
  const timer = useRef<ReturnType<typeof setInterval> | null>(null);

  const stop = () => {
    if (timer.current) clearInterval(timer.current);
    timer.current = null;
    setActive(false);
  };
  useEffect(() => () => { if (timer.current) clearInterval(timer.current); }, []);

  function send(text: string) {
    if (!text.trim()) return;
    stop();
    setQuestion(text.trim());
    setInput("");
    setOutput("");
    setCopied(false);
    setActive(true);
    let index = 0;
    const chunks = project === "sample" && deployment === "sample" ? answer : [
      "### No deployment selected\n",
      "Select the sample project and deployment to see a simulated analysis. For a general check, compare the application port, readiness path, and container startup command.",
    ];
    timer.current = setInterval(() => {
      const chunk = chunks[index++];
      if (chunk) setOutput(previous => previous + chunk);
      if (index === chunks.length) stop();
    }, 210);
  }

  return (
    <AssistantFrame preview>
      <div className="flex min-h-0 flex-1">
        <aside className="hidden w-56 shrink-0 flex-col gap-3 border-r border-border bg-muted/20 p-3 md:flex">
          <Button variant="outline" className="justify-start" onClick={() => { stop(); setQuestion(""); setOutput(""); setInput(""); }}>
            <Plus /> New conversation
          </Button>
          <span className="px-2 text-xs font-medium text-muted-foreground">Preview conversation</span>
          {question && <p className="truncate rounded-md bg-muted px-2 py-2 text-sm">{question}</p>}
        </aside>
        <div className="flex min-w-0 flex-1 flex-col">
          <div className="flex flex-wrap items-center gap-2 border-b border-border px-3 py-2.5">
            <label className="flex items-center gap-2 text-xs text-muted-foreground">
              Project <select className={control} aria-label="Preview project (simulated)" value={project} onChange={event => {
                setProject(event.target.value);
                setDeployment(event.target.value);
              }}><option value="sample">Demo project · Sample API</option><option value="none">No project selected</option></select>
            </label>
            <label className="flex items-center gap-2 text-xs text-muted-foreground">
              Deployment <select className={control} aria-label="Preview deployment (simulated)" value={deployment} disabled={project === "none"}
                onChange={event => setDeployment(event.target.value)}><option value="sample">Demo deployment · Failed build</option><option value="none">No deployment selected</option></select>
            </label>
            <Button className="md:hidden" aria-label="New conversation" variant="ghost" size="icon" onClick={() => { stop(); setQuestion(""); setOutput(""); setInput(""); }}>
              <Plus />
            </Button>
          </div>
          <p className="border-b border-border bg-muted/20 px-4 py-2 text-xs text-muted-foreground">Demo data and simulated responses. No requests go to Persona or your workspace.</p>
          {question ? (
            <section aria-label="Conversation" className="min-h-0 flex-1 overflow-auto px-4 py-5">
              <div className="mx-auto flex max-w-2xl flex-col gap-5">
                <p className="ml-auto max-w-[90%] break-words rounded-xl bg-muted px-4 py-2 text-sm">{question}</p>
                <div className="min-w-0" aria-live="polite">
                  <p className="mb-2 text-xs font-semibold text-muted-foreground">CloudPilot AI</p>
                  {output ? <MessageMarkdown content={output} className="text-sm" /> : <p className="text-sm text-muted-foreground">Preparing sample analysis…</p>}
                </div>
                {!active && (
                  <div className="flex gap-1">
                    <Button variant="ghost" size="sm" onClick={async () => {
                      try { await navigator.clipboard.writeText(output); setCopied(true); } catch { setCopied(false); }
                    }}><Copy /> {copied ? "Copied" : "Copy response"}</Button>
                    <Button variant="ghost" size="sm" onClick={() => send(question)}><RotateCcw /> Retry</Button>
                  </div>
                )}
              </div>
            </section>
          ) : <AssistantWelcome onSelectPrompt={send} />}
          <form className="mx-auto flex w-full max-w-3xl gap-2 p-3" onSubmit={event => { event.preventDefault(); send(input); }}>
            <input aria-label="Ask CloudPilot" placeholder="Ask CloudPilot about a deployment…" value={input}
              onChange={event => setInput(event.target.value)} className={`${control} flex-1 px-3`} maxLength={4000} />
            {active
              ? <Button type="button" aria-label="Stop generation" variant="outline" size="icon" onClick={stop}><Square /></Button>
              : <Button type="submit" aria-label="Send message" size="icon" disabled={!input.trim()}><ArrowUp /></Button>}
          </form>
        </div>
      </div>
    </AssistantFrame>
  );
}
