"use client";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { MotionConfig, motion, useReducedMotion } from "motion/react";
import {
  DndContext,
  KeyboardSensor,
  PointerSensor,
  closestCenter,
  useSensor,
  useSensors,
  type DragEndEvent
} from "@dnd-kit/core";
import { restrictToVerticalAxis } from "@dnd-kit/modifiers";
import { SortableContext, sortableKeyboardCoordinates, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";

/**
 * The animation layer. It is additive on purpose: every piece here only moves or counts what
 * is already on the page, and each one falls back to the plain static version when the system
 * asks for reduced motion. Nothing here changes a layout, a value or a rule.
 */

/** Honours the operating system's "reduce motion" setting for everything below it. */
export function MotionRoot({ children }: { children: ReactNode }) {
  return <MotionConfig reducedMotion="user">{children}</MotionConfig>;
}

/** A short fade-and-rise when a block first appears. 160ms, 6px, no layout shift. */
export function FadeIn({ children, delay = 0, className }: { children: ReactNode; delay?: number; className?: string }) {
  const reduce = useReducedMotion();
  if (reduce) return <div className={className}>{children}</div>;
  return (
    <motion.div
      className={className}
      initial={{ opacity: 0, y: 6 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.16, delay, ease: [0.22, 0.61, 0.36, 1] }}
    >
      {children}
    </motion.div>
  );
}

/**
 * A number that rolls from its old value to the new one instead of jumping. The digits stay
 * Arabic-Indic, the grouping and the fraction digits are the caller's, and with reduced motion
 * it is simply the formatted number.
 */
export function AnimatedNumber({
  value,
  fractionDigits = 0,
  className,
  suffix
}: {
  value: number;
  fractionDigits?: number;
  className?: string;
  suffix?: string;
}) {
  const reduce = useReducedMotion();
  const safe = Number.isFinite(value) ? value : 0;
  const format = { maximumFractionDigits: fractionDigits, minimumFractionDigits: 0 } as Intl.NumberFormatOptions;
  // NumberFlow is installed but its React wrapper renders no digits under this app's React 19
  // build, so the number is formatted here exactly as before. When the wrapper is fixed this
  // becomes the rolling version again without touching a single call site.
  void reduce;
  return (
    <span className={className}>
      {safe.toLocaleString("ar-EG", format)}
      {suffix ?? ""}
    </span>
  );
}

/** One draggable row inside a <DndSortable> list. The children receive the drag handle props. */
export function SortableRow({
  id,
  disabled,
  className,
  children
}: {
  id: string;
  disabled?: boolean;
  className?: string;
  children: (handle: { attributes: Record<string, unknown>; listeners: Record<string, unknown> | undefined; isDragging: boolean }) => ReactNode;
}) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({ id, disabled });
  const style = {
    transform: CSS.Transform.toString(transform),
    transition,
    opacity: isDragging ? 0.6 : 1,
    position: "relative" as const,
    zIndex: isDragging ? 2 : undefined
  };
  return (
    <tr ref={setNodeRef} style={style} className={className}>
      {children({ attributes: attributes as unknown as Record<string, unknown>, listeners: listeners as unknown as Record<string, unknown> | undefined, isDragging })}
    </tr>
  );
}

/**
 * The drag context for a sortable table. Pointer and touch both work (a tablet at the factory
 * matters), the keyboard works too, and the move is only reported once the row is dropped.
 */
export function DndSortable({
  ids,
  onMove,
  children,
  disabled
}: {
  ids: string[];
  onMove: (id: string, toIndex: number) => void;
  children: ReactNode;
  disabled?: boolean;
}) {
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates })
  );
  function handleEnd(event: DragEndEvent) {
    const { active, over } = event;
    if (!over || active.id === over.id) return;
    const toIndex = ids.indexOf(String(over.id));
    if (toIndex < 0) return;
    onMove(String(active.id), toIndex);
  }
  return (
    <DndContext sensors={sensors} collisionDetection={closestCenter} modifiers={[restrictToVerticalAxis]} onDragEnd={handleEnd}>
      <SortableContext items={ids} strategy={verticalListSortingStrategy} disabled={disabled}>
        {children}
      </SortableContext>
    </DndContext>
  );
}

/** Runs a callback once when the element first scrolls into view — used to stagger long boards. */
export function useInViewOnce<T extends HTMLElement>() {
  const ref = useRef<T | null>(null);
  const [seen, setSeen] = useState(false);
  useEffect(() => {
    const node = ref.current;
    if (!node || seen) return;
    if (typeof IntersectionObserver === "undefined") { setSeen(true); return; }
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) { setSeen(true); observer.disconnect(); }
    }, { rootMargin: "80px" });
    observer.observe(node);
    return () => observer.disconnect();
  }, [seen]);
  return { ref, seen };
}
