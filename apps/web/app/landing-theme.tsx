"use client";

import { Moon, Sun } from "lucide-react";
import { useTheme } from "next-themes";
import styles from "./landing.module.css";

export function LandingTheme() {
  const { resolvedTheme, setTheme } = useTheme();

  return (
    <button
      type="button"
      className={styles.themeToggle}
      aria-label="Toggle light or dark theme"
      title="Toggle light or dark theme"
      onClick={() => setTheme(resolvedTheme === "dark" ? "light" : "dark")}
    >
      <Moon className={styles.moon} size={17} aria-hidden="true" />
      <Sun className={styles.sun} size={17} aria-hidden="true" />
    </button>
  );
}
