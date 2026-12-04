"use client";

import * as React from "react";
import { ItemGroup } from "@/components/ui/item";
import { ToolCallCard } from "./tool-call-card";
import { useRenderToolCall, type PersonaToolCall, type PersonaTodo } from "@personaai/react";

function ToolCallTrace({
  toolCalls,
  todos,
  onOpenSubagent,
  onOpenWorkspaceFile,
}: {
  toolCalls: PersonaToolCall[];
  todos?: PersonaTodo[];
  onOpenSubagent?: (toolCallId: string) => void;
  /** present_file's card calls this when the user clicks its Open button — no longer an auto-fired side effect. */
  onOpenWorkspaceFile?: (path: string) => void;
}) {
  // Custom UIs registered with useRenderTool / useFrontendTool({ render }) /
  // useHumanInTheLoop / useComponent (see frontend-tools.tsx). Called before
  // the early return to keep hook order stable.
  const renderToolCall = useRenderToolCall();

  if (!toolCalls.length) return null;

  // One ItemGroup per run of tool calls. An MCP App block used to flush the
  // current group so it could stand alone, which split a run of consecutive
  // calls into two visually separate clusters around it — it now renders
  // inside the same group, keeping the sequence intact.
  const elements: React.ReactNode[] = [];
  let currentGroup: React.ReactNode[] = [];
  let groupKey: string | undefined;

  const flushGroup = () => {
    if (currentGroup.length === 0) return;
    elements.push(
      <ItemGroup key={`group-${groupKey}`} className="gap-1.5!">
        {currentGroup}
      </ItemGroup>
    );
    currentGroup = [];
    groupKey = undefined;
  };

  for (const tc of toolCalls) {
    groupKey ??= tc.toolCallId;
    const customUi = renderToolCall(tc);
    if (customUi) {
      currentGroup.push(
        // p-px: Card draws its outline as `ring-1` (a box-shadow *outside* the
        // box), and the chat scroll viewport clips overflow — flush against its
        // left edge the ring's left side was cut off. 1px of room keeps it.
        <div key={`tool-ui-${tc.toolCallId}`} className="w-full p-px">
          {customUi}
        </div>
      );
    } else {
      currentGroup.push(
        <ToolCallCard
          key={tc.toolCallId}
          toolCall={tc}
          todos={todos}
          onOpenSubagent={onOpenSubagent}
          onOpenFile={onOpenWorkspaceFile}
        />
      );
    }
  }
  flushGroup();

  return <div className="flex flex-col gap-1.5">{elements}</div>;
}

export { ToolCallTrace };

