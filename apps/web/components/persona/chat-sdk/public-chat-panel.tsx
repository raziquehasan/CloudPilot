"use client";

import { X } from "lucide-react";
import { useId, useRef, useState } from "react";
import { PersonaLauncherIcon } from "./persona-launcher-icon";
import styles from "./public-chat-panel.module.css";

export function PublicChatPanel() {
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const statusId = useId();
  const dialogId = useId();
  const [isOpen, setOpen] = useState(false);

  function openChat() {
    if (!dialog.current) return;
    dialog.current.showModal();
    setOpen(true);
  }

  return (
    <div className={styles.chat}>
      <button
        type="button"
        className={styles.launcher}
        aria-label="Open CloudPilot AI chat"
        aria-haspopup="dialog"
        aria-controls={dialogId}
        aria-expanded={isOpen}
        onClick={openChat}
      >
        <PersonaLauncherIcon />
      </button>
      <dialog
        id={dialogId}
        ref={dialog}
        className={styles.dialog}
        aria-labelledby={titleId}
        aria-describedby={statusId}
        onClose={() => setOpen(false)}
      >
        <header className={styles.header}>
          <span className={styles.mark}><PersonaLauncherIcon /></span>
          <h2 id={titleId}>CloudPilot AI</h2>
          <button
            type="button"
            className={styles.close}
            aria-label="Close chat"
            onClick={() => dialog.current?.close()}
          >
            <X size={20} aria-hidden="true" />
          </button>
        </header>
        <div className={styles.body}>
          <h3>Public chat unavailable</h3>
          <p id={statusId}>Public chat requires verified server configuration and security approval.</p>
          <nav className={styles.links} aria-label="CloudPilot help">
            <a href="#workflow" onClick={() => dialog.current?.close()}>Deployment workflow</a>
            <a href="#faq" onClick={() => dialog.current?.close()}>Read the FAQ</a>
          </nav>
        </div>
      </dialog>
    </div>
  );
}
