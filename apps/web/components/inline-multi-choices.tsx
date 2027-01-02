"use client";

import { useMemo, useState } from "react";

type Option = { value: string; label: string; meta?: string };

// The same Arabic-friendly matching the single-choice list uses, so searching "احمد" finds
// "أحمد" and searching "الجوده" finds "الجودة".
const normalize = (text: string) =>
  text
    .toLocaleLowerCase("ar-EG")
    .replace(/[\u064B-\u0652\u0640]/g, "")
    .replace(/[أإآٱ]/g, "ا")
    .replace(/ى/g, "ي")
    .replace(/ة/g, "ه");

/**
 * Several choices from one in-page panel: search on top, the options underneath, and a tick on
 * every pick. The audience builder uses it so a role, a user and a tag can be combined instead
 * of picking one kind of audience.
 */
export function InlineMultiChoices({
  values,
  onChange,
  options,
  searchPlaceholder = "ابحث...",
  emptyLabel = "لا توجد نتائج مطابقة",
  maxHeight = 220,
  ariaLabel
}: {
  values: string[];
  onChange: (values: string[]) => void;
  options: Option[];
  searchPlaceholder?: string;
  emptyLabel?: string;
  maxHeight?: number;
  ariaLabel?: string;
}) {
  const [query, setQuery] = useState("");
  const selected = useMemo(() => new Set(values), [values]);
  const filtered = useMemo(() => {
    const needle = normalize(query.trim());
    if (!needle) return options;
    return options.filter((option) => normalize(option.label + " " + (option.meta ?? "")).includes(needle));
  }, [options, query]);

  function toggle(value: string) {
    const next = new Set(selected);
    if (next.has(value)) next.delete(value);
    else next.add(value);
    onChange([...next]);
  }

  return (
    <div className="inline-choices">
      <input
        className="inline-choices-search"
        value={query}
        onChange={(event) => setQuery(event.target.value)}
        placeholder={searchPlaceholder}
        aria-label={ariaLabel ?? searchPlaceholder}
      />
      <div className="inline-choices-list" style={{ maxHeight }}>
        {filtered.map((option) => {
          const active = selected.has(option.value);
          return (
            <button
              type="button"
              key={option.value}
              className={"inline-choice" + (active ? " active" : "")}
              aria-pressed={active}
              onClick={() => toggle(option.value)}
            >
              <span className="inline-choice-mark">{active ? "✓" : ""}</span>
              <span className="inline-choice-label">{option.label}</span>
              {option.meta ? <span className="inline-choice-meta">{option.meta}</span> : null}
            </button>
          );
        })}
        {!filtered.length && <div className="form-hint" style={{ padding: "10px 12px" }}>{emptyLabel}</div>}
      </div>
    </div>
  );
}
