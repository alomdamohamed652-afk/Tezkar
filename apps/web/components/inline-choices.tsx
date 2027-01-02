"use client";

import { useMemo, useState } from "react";

type Option = { value: string; label: string; meta?: string };

// Arabic-friendly matching, the same normalisation the searchable select uses, so searching
// "احمد" finds "أحمد".
const normalize = (text: string) =>
  text
    .toLocaleLowerCase("ar-EG")
    .replace(/[\u064B-\u0652\u0640]/g, "")
    .replace(/[أإآٱ]/g, "ا")
    .replace(/ى/g, "ي")
    .replace(/ة/g, "ه");

/**
 * Choices that live inside the page: a search field on top and the options listed underneath,
 * no dropdown and no overlay. Used where the choice is part of the page itself, such as the
 * notification filters, so the list reads the same on a phone as it does on a desk.
 */
export function InlineChoices({
  value,
  onChange,
  options,
  searchPlaceholder = "ابحث...",
  emptyLabel = "لا توجد نتائج مطابقة",
  maxHeight = 240
}: {
  value: string;
  onChange: (value: string) => void;
  options: Option[];
  searchPlaceholder?: string;
  emptyLabel?: string;
  maxHeight?: number;
}) {
  const [query, setQuery] = useState("");
  const filtered = useMemo(() => {
    const needle = normalize(query.trim());
    if (!needle) return options;
    return options.filter((option) => normalize(option.label + " " + (option.meta ?? "")).includes(needle));
  }, [options, query]);

  return (
    <div className="inline-choices">
      <input
        className="inline-choices-search"
        value={query}
        onChange={(event) => setQuery(event.target.value)}
        placeholder={searchPlaceholder}
        aria-label={searchPlaceholder}
      />
      <div className="inline-choices-list" style={{ maxHeight }}>
        {filtered.map((option) => (
          <button
            type="button"
            key={option.value}
            className={"inline-choice" + (option.value === value ? " active" : "")}
            aria-pressed={option.value === value}
            onClick={() => onChange(option.value)}
          >
            <span className="inline-choice-mark">{option.value === value ? "✓" : ""}</span>
            <span className="inline-choice-label">{option.label}</span>
            {option.meta ? <span className="inline-choice-meta">{option.meta}</span> : null}
          </button>
        ))}
        {!filtered.length && <div className="form-hint" style={{ padding: "10px 12px" }}>{emptyLabel}</div>}
      </div>
    </div>
  );
}
