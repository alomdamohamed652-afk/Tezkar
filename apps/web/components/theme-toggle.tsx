"use client";
import { useEffect, useState } from "react";

const KEY = "tezkar_theme";

export function ThemeToggle() {
  const [dark, setDark] = useState(false);
  useEffect(() => { setDark(document.documentElement.dataset.theme === "dark"); }, []);
  function toggle() {
    const next = !dark;
    setDark(next);
    if (next) document.documentElement.dataset.theme = "dark";
    else delete document.documentElement.dataset.theme;
    try { window.localStorage.setItem(KEY, next ? "dark" : "light"); } catch { /* storage blocked: choice lasts for this tab only */ }
  }
  return (
    <button type="button" className="nav-item theme-toggle" onClick={toggle} aria-pressed={dark} title={dark ? "التحويل للوضع الفاتح" : "التحويل للوضع الداكن"}>
      <span className="nav-icon">{dark ? "☀" : "☾"}</span>
      <span className="nav-label">{dark ? "الوضع الفاتح" : "الوضع الداكن"}</span>
    </button>
  );
}
