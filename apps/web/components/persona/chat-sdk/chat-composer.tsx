"use client";

import * as React from "react";
import {
  ArrowUpIcon,
  SquareIcon,
  PaperclipIcon,
  XIcon,
  UploadSimpleIcon,
  FileIcon,
} from "@phosphor-icons/react";
import { Spinner } from "@/components/ui/spinner";
import type { PersonaAttachment } from "@personaai/react";
import { InputGroup, InputGroupTextarea, InputGroupAddon, InputGroupButton } from "@/components/ui/input-group";

function formatFileSize(bytes: number): string {
  if (!bytes || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function ChatComposer({
  value,
  onChange,
  onSend,
  onStop,
  isStreaming = false,
  disabled = false,
  placeholder,
  attachments,
  onAddAttachments,
  onRemoveAttachment,
  isUploadingAttachments = false,
  attachmentError,
}: {
  value: string;
  onChange: (value: string) => void;
  onSend: () => void;
  onStop?: () => void;
  isStreaming?: boolean;
  disabled?: boolean;
  placeholder?: string;
  attachments?: PersonaAttachment[];
  onAddAttachments?: (files: FileList | File[] | null) => void;
  onRemoveAttachment?: (id: string) => void;
  isUploadingAttachments?: boolean;
  attachmentError?: string | null;
}) {
  const fileInputRef = React.useRef<HTMLInputElement | null>(null);
  const [isDragging, setIsDragging] = React.useState(false);
  const dragCounter = React.useRef(0);
  const trimmed = value.trim();
  const hasReadyAttachments =
    (attachments?.filter((a) => a.status === "ready").length ?? 0) > 0;
  const canSend =
    (trimmed || hasReadyAttachments) && !disabled && !isUploadingAttachments && !isStreaming;

  const submit = () => {
    if (!canSend || isStreaming) return;
    onSend();
  };

  const addImages = (files: File[]) => {
    if (files.length === 0) return;
    onAddAttachments?.(files);
  };

  const handlePaste = (e: React.ClipboardEvent) => {
    if (e.clipboardData.files && e.clipboardData.files.length > 0) {
      const files = Array.from(e.clipboardData.files);
      if (files.length > 0) {
        e.preventDefault();
        addImages(files);
      }
    }
  };

  const handleDragEnter = (e: React.DragEvent) => {
    e.preventDefault();
    dragCounter.current += 1;
    if (e.dataTransfer.items && e.dataTransfer.items.length > 0) {
      setIsDragging(true);
    }
  };

  const handleDragLeave = (e: React.DragEvent) => {
    e.preventDefault();
    dragCounter.current -= 1;
    if (dragCounter.current <= 0) {
      dragCounter.current = 0;
      setIsDragging(false);
    }
  };

  const handleDragOver = (e: React.DragEvent) => {
    e.preventDefault();
  };

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    dragCounter.current = 0;
    setIsDragging(false);
    if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
      const files = Array.from(e.dataTransfer.files);
      addImages(files);
    }
  };

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
      onPaste={onAddAttachments ? handlePaste : undefined}
      onDragEnter={onAddAttachments ? handleDragEnter : undefined}
      onDragLeave={onAddAttachments ? handleDragLeave : undefined}
      onDragOver={onAddAttachments ? handleDragOver : undefined}
      onDrop={onAddAttachments ? handleDrop : undefined}
      className="relative"
    >
      {onAddAttachments && <input
        ref={fileInputRef}
        type="file"
        accept="image/png,image/jpeg,image/webp,image/gif"
        multiple
        className="hidden"
        onChange={(e) => {
          if (e.target.files && e.target.files.length > 0) {
            addImages(Array.from(e.target.files));
            e.target.value = "";
          }
        }}
      />}

      {/* Drag & Drop Visual Overlay */}
      {isDragging && (
        <div className="absolute inset-0 z-20 flex flex-col items-center justify-center rounded-lg border-2 border-dashed border-primary bg-background/95 backdrop-blur-xs animate-in fade-in-0 zoom-in-95 duration-100 pointer-events-none">
          <UploadSimpleIcon className="size-6 text-primary animate-bounce mb-1" />
          <span className="text-xs font-semibold text-primary">Drop images or files to attach</span>
          <span className="text-[10px] text-muted-foreground mt-0.5">
            PNG, JPG, WEBP, GIF (up to 5 MB each)
          </span>
        </div>
      )}

      <InputGroup>
        {attachments && attachments.length > 0 && (
          <InputGroupAddon align="block-start" className="flex-wrap gap-2 pb-2 pt-1">
            {attachments.map((att) => (
              <div
                key={att.id}
                className="group relative flex items-center gap-2 rounded-md border border-border/70 bg-card/60 hover:bg-card/90 p-1.5 pr-2 transition-all shadow-2xs max-w-[200px]"
              >
                {/* Thumbnail / Icon */}
                <div className="relative size-7 shrink-0 rounded overflow-hidden border border-border/40 bg-muted flex items-center justify-center">
                  {att.previewUrl ? (
                    <>
                      {/* eslint-disable-next-line @next/next/no-img-element */}
                      <img
                        src={att.previewUrl}
                        alt={att.name}
                        className="size-full object-cover"
                      />
                    </>
                  ) : (
                    <FileIcon className="size-3.5 text-muted-foreground" />
                  )}
                  {att.status === "uploading" && (
                    <div className="absolute inset-0 bg-background/70 flex items-center justify-center">
                      <Spinner className="size-3 text-primary" />
                    </div>
                  )}
                </div>

                {/* Name & Size badge */}
                <div className="flex flex-col min-w-0 pr-1 leading-tight">
                  <span
                    className="truncate text-[11px] font-medium text-foreground max-w-[110px]"
                    title={att.name}
                  >
                    {att.name}
                  </span>
                  <span className="text-[10px] text-muted-foreground font-mono">
                    {formatFileSize(att.size)}
                  </span>
                </div>

                {att.status === "error" && (
                  <span className="text-[9px] font-semibold text-destructive shrink-0">
                    Failed
                  </span>
                )}

                {/* Remove button */}
                {onRemoveAttachment && (
                  <button
                    type="button"
                    onClick={() => onRemoveAttachment(att.id)}
                    className="size-4 shrink-0 rounded-full flex items-center justify-center text-muted-foreground hover:text-destructive hover:bg-destructive/10 transition-colors ml-auto"
                    aria-label={`Remove ${att.name}`}
                  >
                    <XIcon className="size-3" />
                  </button>
                )}
              </div>
            ))}
          </InputGroupAddon>
        )}

        <InputGroupTextarea
          value={value}
          onChange={(e) => onChange(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              submit();
            }
          }}
          aria-label="Message the assistant"
          placeholder={placeholder ?? "Ask anything…"}
          rows={1}
          disabled={disabled}
          className="max-h-40"
        />

        <InputGroupAddon align="block-end" className="justify-between">
          <div className="flex items-center gap-1.5">
            {onAddAttachments && <InputGroupButton
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label="Attach images"
              disabled={disabled || isStreaming || (attachments?.length ?? 0) >= 4}
              onClick={() => fileInputRef.current?.click()}
            >
              <PaperclipIcon className="size-4" />
            </InputGroupButton>}
            {attachmentError && (
              <span className="text-[11px] text-destructive truncate max-w-[200px]" title={attachmentError}>
                {attachmentError}
              </span>
            )}
          </div>

          <div className="flex items-center gap-1.5">
            {isStreaming ? (
              <InputGroupButton
                type="button"
                variant="secondary"
                size="icon-sm"
                aria-label="Stop generating"
                onClick={onStop}
              >
                <SquareIcon weight="fill" />
              </InputGroupButton>
            ) : (
              <InputGroupButton
                type="submit"
                variant="default"
                size="icon-sm"
                aria-label="Send message"
                // Dim but not natively disabled (see note above): pointer-events
                // off so an empty click no-ops and focuses the field instead.
                className={canSend ? undefined : "pointer-events-none opacity-40"}
              >
                {isUploadingAttachments ? <Spinner className="size-3.5" /> : <ArrowUpIcon />}
              </InputGroupButton>
            )}
          </div>
        </InputGroupAddon>
      </InputGroup>
    </form>
  );
}

export { ChatComposer };
