"use client";
import { useEffect, useRef, useState } from "react";
import { api } from "../lib/api";

/**
 * A small dhikr card that shows up on its own every few minutes and then goes away.
 *
 * The list and the schedule are fetched once and kept in localStorage, so turning the card
 * costs no requests at all: it rotates from the cache even when the network is slow or gone.
 * The cached copy is refreshed in the background at most once a day.
 */
const CACHE_KEY = "tezkar.adhkar.cache.v1";
const MUTED_KEY = "tezkar.adhkar.muted";
const CACHE_TTL = 24 * 60 * 60 * 1000;
const SHOW_MS = 15000;
const GAP_MS = 5 * 60 * 1000;

type Item = { id: string; body: string; kind: string };
type Settings = { enabled: boolean; intervalHours: number; windowStartHour: number; windowEndHour: number };
type Cache = { items: Item[]; settings: Settings; fetchedAt: number; index: number };

const DEFAULT_SETTINGS: Settings = { enabled: true, intervalHours: 3, windowStartHour: 8, windowEndHour: 22 };

function readCache(): Cache | null {
  try {
    const raw = window.localStorage.getItem(CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Cache;
    if (!Array.isArray(parsed.items) || !parsed.items.length) return null;
    return { ...parsed, settings: { ...DEFAULT_SETTINGS, ...(parsed.settings ?? {}) }, index: Number(parsed.index ?? 0) };
  } catch {
    return null;
  }
}

function writeCache(cache: Cache) {
  try {
    window.localStorage.setItem(CACHE_KEY, JSON.stringify(cache));
  } catch {
    /* private mode: the card simply runs from memory for this visit */
  }
}

function insideWindow(settings: Settings) {
  const hour = new Date().getHours();
  return hour >= settings.windowStartHour && hour < settings.windowEndHour;
}

export function AdhkarTicker() {
  const [text, setText] = useState<string | null>(null);
  const [kind, setKind] = useState("DHIKR");
  const cacheRef = useRef<Cache | null>(null);
  const hiddenRef = useRef(false);

  // One request at most per day; everything else is served from the cache.
  useEffect(() => {
    const cached = readCache();
    cacheRef.current = cached;
    const stale = !cached || Date.now() - cached.fetchedAt > CACHE_TTL;
    if (!stale) return;
    void api<{ data: { items: Item[]; settings: Settings } }>("/api/adhkar")
      .then((result) => {
        if (!result.data?.items?.length) return;
        const next: Cache = {
          items: result.data.items,
          settings: { ...DEFAULT_SETTINGS, ...result.data.settings },
          fetchedAt: Date.now(),
          index: cached?.index ?? 0
        };
        cacheRef.current = next;
        writeCache(next);
      })
      .catch(() => {
        /* keep whatever is cached; the card still rotates from it */
      });
  }, []);

  useEffect(() => {
    let showTimer: ReturnType<typeof setTimeout>;
    let gapTimer: ReturnType<typeof setTimeout>;

    const cycle = () => {
      const cache = cacheRef.current;
      const muted = (() => {
        try { return window.localStorage.getItem(MUTED_KEY) === "1"; } catch { return false; }
      })();
      if (!cache || !cache.settings.enabled || muted || hiddenRef.current || !insideWindow(cache.settings)) {
        gapTimer = setTimeout(cycle, GAP_MS);
        return;
      }
      const nextIndex = (cache.index + 1) % cache.items.length;
      const item = cache.items[nextIndex];
      if (!item) {
        gapTimer = setTimeout(cycle, GAP_MS);
        return;
      }
      cacheRef.current = { ...cache, index: nextIndex };
      writeCache(cacheRef.current);
      setKind(item.kind);
      setText(item.body);
      showTimer = setTimeout(() => {
        setText(null);
        gapTimer = setTimeout(cycle, GAP_MS);
      }, SHOW_MS);
    };

    // The first card waits a little so it does not compete with the page loading.
    gapTimer = setTimeout(cycle, 8000);
    return () => {
      clearTimeout(showTimer);
      clearTimeout(gapTimer);
    };
  }, []);

  if (!text) return null;

  return (
    <aside className="adhkar-card" role="status" aria-live="polite">
      <div className="adhkar-card-head">
        <span className="adhkar-card-title">{kind === "SALAWAT" ? "صلّى الله عليه وسلّم" : "اذكر الله"}</span>
        <button type="button" className="adhkar-card-x" aria-label="إغلاق" onClick={() => setText(null)}>×</button>
      </div>
      <p className="adhkar-card-text">{text}</p>
      <button
        type="button"
        className="adhkar-card-mute"
        onClick={() => {
          hiddenRef.current = true;
          try { window.localStorage.setItem(MUTED_KEY, "1"); } catch { /* ignore */ }
          setText(null);
        }}
      >
        إيقاف التنبيه
      </button>
    </aside>
  );
}
