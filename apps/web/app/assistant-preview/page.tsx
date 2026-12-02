import { notFound } from "next/navigation";
import { assistantPreviewEnabled } from "@/lib/assistant-policy";
import { AssistantPreview } from "./assistant-preview";

export default function AssistantPreviewPage() {
  if (!assistantPreviewEnabled()) notFound();
  return <AssistantPreview />;
}
