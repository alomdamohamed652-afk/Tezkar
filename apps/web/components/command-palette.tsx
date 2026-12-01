"use client";
import { useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { createPortal } from "react-dom";

export type PaletteItem = { icon: string; label: string; href: string; group: string };

// Arabic-friendly matching: ignore diacritics, tatweel and alef/yaa/taa-marbuta variants.
function norm(s: string) {
  return s.toLowerCase().replace(/[\u064B-\u0652\u0640]/g, "").replace(/[أإآ]/g, "ا").replace(/ى/g, "ي").replace(/ة/g, "ه").trim();
}

export function CommandPalette({ items }: { items: PaletteItem[] }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState("");
  const [active, setActive] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") { e.preventDefault(); setOpen(o => !o); }
    }
    function onOpen() { setOpen(true); }
    window.addEventListener("keydown", onKey);
    window.addEventListener("tezkar:open-palette", onOpen);
    return () => { window.removeEventListener("keydown", onKey); window.removeEventListener("tezkar:open-palette", onOpen); };
  }, []);

  useEffect(() => { if (open) { setQ(""); setActive(0); window.setTimeout(() => inputRef.current?.focus(), 30); } }, [open]);

  const results = useMemo(() => {
    const n = norm(q);
    if (!n) return items;
    return items.filter(i => norm(i.label).includes(n) || norm(i.group).includes(n));
  }, [items, q]);

  function go(item?: PaletteItem) {
    if (!item) return;
    setOpen(false);
    router.push(item.href);
  }

  if (!open) return null;
  // Portal to body: in dark mode .sidebar carries an invert filter, which would
  // trap position:fixed children inside the sidebar and break the palette layout.
  return createPortal(
    <div className="modal-backdrop palette-backdrop" onClick={() => setOpen(false)} role="presentation">
      <div className="palette" role="dialog" aria-modal="true" aria-label="بحث سريع عن صفحة" onClick={e => e.stopPropagation()}>
        <input
          ref={inputRef}
          className="palette-input"
          value={q}
          placeholder="ابحث عن صفحة…"
          aria-label="ابحث عن صفحة"
          onChange={e => { setQ(e.target.value); setActive(0); }}
          onKeyDown={e => {
            if (e.key === "Escape") setOpen(false);
            else if (e.key === "ArrowDown") { e.preventDefault(); setActive(a => Math.min(a + 1, results.length - 1)); }
            else if (e.key === "ArrowUp") { e.preventDefault(); setActive(a => Math.max(a - 1, 0)); }
            else if (e.key === "Enter") { e.preventDefault(); go(results[active]); }
          }}
        />
        <div className="palette-list" role="listbox">
          {results.length === 0 ? <div className="palette-empty">مفيش صفحة بالاسم ده</div> : results.map((r, i) => (
            <button type="button" key={r.href} role="option" aria-selected={i === active} className={"palette-item" + (i === active ? " active" : "")} onMouseEnter={() => setActive(i)} onClick={() => go(r)}>
              <span className="palette-icon" aria-hidden="true">{r.icon}</span>
              <span className="palette-label">{r.label}</span>
              {r.group ? <span className="palette-group">{r.group}</span> : null}
            </button>
          ))}
        </div>
        <div className="palette-hint">↑ ↓ للتنقل · Enter للفتح · Esc للإغلاق</div>
      </div>
    </div>,
    document.body
  );
}

export function PaletteButton() {
  return (
    <button type="button" className="palette-trigger" onClick={() => window.dispatchEvent(new Event("tezkar:open-palette"))} aria-label="بحث سريع عن صفحة (Ctrl+K)">
      <span aria-hidden="true">⌕</span><span className="nav-label">ابحث عن صفحة</span><kbd>Ctrl K</kbd>
    </button>
  );
}
