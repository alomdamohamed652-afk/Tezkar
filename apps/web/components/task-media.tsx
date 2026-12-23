"use client";

import { useEffect, useRef, useState } from "react";
import {
  MAX_VOICE_SECONDS,
  PHOTO_STEPS,
  attachmentUrl,
  base64FromDataUrl,
  decodedByteLength,
  fitWithin,
  formatDuration,
  mediaSummaryLabel,
  pickAudioMimeType,
  validateAttachmentSize
} from "../lib/task-media.mjs";

export type Attachment = {
  id: string;
  kind: "PHOTO" | "VOICE";
  mime_type: string;
  byte_size: number;
  duration_seconds: number | null;
  width: number | null;
  height: number | null;
  created_at: string;
  author_name?: string;
};

export type DraftAttachment = {
  key: string;
  kind: "PHOTO" | "VOICE";
  mimeType: string;
  dataBase64: string;
  durationSeconds?: number;
  width?: number;
  height?: number;
  previewUrl?: string;
};

let draftCounter = 0;
function nextKey() {
  draftCounter += 1;
  return "draft-" + draftCounter;
}

function readAsDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ""));
    reader.onerror = () => reject(new Error("تعذر قراءة الملف"));
    reader.readAsDataURL(blob);
  });
}

// One canvas pass per attempt: resize to the step's longest edge and encode as JPEG. The browser
// does the compressing, so nothing heavy is uploaded and the server never sees the original photo.
async function compressPhoto(file: File): Promise<DraftAttachment> {
  const objectUrl = URL.createObjectURL(file);
  try {
    const image = await new Promise<HTMLImageElement>((resolve, reject) => {
      const element = new Image();
      element.onload = () => resolve(element);
      element.onerror = () => reject(new Error("تعذر قراءة الصورة"));
      element.src = objectUrl;
    });
    let lastError: Error | null = null;
    for (const step of PHOTO_STEPS) {
      const target = fitWithin(image.naturalWidth || image.width, image.naturalHeight || image.height, step.maxEdge);
      const canvas = document.createElement("canvas");
      canvas.width = target.width;
      canvas.height = target.height;
      const context = canvas.getContext("2d");
      if (!context) throw new Error("تعذر تجهيز الصورة");
      context.drawImage(image, 0, 0, target.width, target.height);
      const dataUrl = canvas.toDataURL("image/jpeg", step.quality);
      const parsed = base64FromDataUrl(dataUrl);
      const sizeError = validateAttachmentSize(decodedByteLength(parsed.base64));
      if (!sizeError) {
        return {
          key: nextKey(),
          kind: "PHOTO",
          mimeType: parsed.mimeType,
          dataBase64: parsed.base64,
          width: target.width,
          height: target.height,
          previewUrl: dataUrl
        };
      }
      lastError = new Error(sizeError);
    }
    throw lastError ?? new Error("تعذر ضغط الصورة");
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

export function PhotoPickerButton({ disabled, onPicked, label = "📷 صورة" }: {
  disabled?: boolean;
  onPicked: (items: DraftAttachment[]) => void;
  label?: string;
}) {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function handleFiles(files: FileList | null) {
    if (!files || !files.length) return;
    setBusy(true);
    setError("");
    const picked: DraftAttachment[] = [];
    try {
      for (const file of Array.from(files).slice(0, 4)) {
        if (!file.type.startsWith("image/")) continue;
        picked.push(await compressPhoto(file));
      }
      if (picked.length) onPicked(picked);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "تعذر إرفاق الصورة");
    } finally {
      setBusy(false);
      if (inputRef.current) inputRef.current.value = "";
    }
  }

  return <>
    <input
      ref={inputRef}
      type="file"
      accept="image/*"
      multiple
      hidden
      onChange={event => void handleFiles(event.target.files)}
    />
    <button
      type="button"
      className="secondary-btn tk-tool"
      disabled={disabled || busy}
      onClick={() => inputRef.current?.click()}
      title={label}
    >
      {busy ? "جارٍ الضغط..." : label}
    </button>
    {error && <span className="form-hint tk-error">{error}</span>}
  </>;
}

export function VoiceRecorderButton({ disabled, onRecorded, onSend, onPendingChange, label = "🎙️ تسجيل" }: {
  disabled?: boolean;
  onRecorded: (item: DraftAttachment) => void;
  onSend?: (item: DraftAttachment) => void;
  onPendingChange?: (pending: boolean) => void;
  label?: string;
}) {
  const recorderRef = useRef<MediaRecorder | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const streamRef = useRef<MediaStream | null>(null);
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const startedAtRef = useRef(0);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const pendingRef = useRef<string | null>(null);
  const [recording, setRecording] = useState(false);
  const [seconds, setSeconds] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  // A finished recording waits here until the author listens to it and decides.
  const [pending, setPending] = useState<{ item: DraftAttachment; url: string } | null>(null);
  const [playing, setPlaying] = useState(false);
  const [elapsed, setElapsed] = useState(0);

  function cleanup() {
    if (timerRef.current) clearInterval(timerRef.current);
    timerRef.current = null;
    streamRef.current?.getTracks().forEach(track => track.stop());
    streamRef.current = null;
    recorderRef.current = null;
  }

  useEffect(() => () => {
    cleanup();
    if (pendingRef.current) URL.revokeObjectURL(pendingRef.current);
  }, []);

  function clearPending() {
    if (pendingRef.current) URL.revokeObjectURL(pendingRef.current);
    pendingRef.current = null;
    setPending(null);
    setPlaying(false);
    setElapsed(0);
    onPendingChange?.(false);
  }

  function togglePlayback() {
    const audio = audioRef.current;
    if (!audio) return;
    if (audio.paused) {
      audio.play().then(() => setPlaying(true)).catch(() => setError("تعذر تشغيل التسجيل"));
    } else {
      audio.pause();
      setPlaying(false);
    }
  }

  function commitPending() {
    if (!pending) return;
    const item = pending.item;
    audioRef.current?.pause();
    clearPending();
    if (onSend) onSend(item);
    else onRecorded(item);
  }

  function stop() {
    const recorder = recorderRef.current;
    if (recorder && recorder.state !== "inactive") recorder.stop();
    if (timerRef.current) clearInterval(timerRef.current);
    timerRef.current = null;
    setRecording(false);
  }

  async function start() {
    setError("");
    if (typeof navigator === "undefined" || !navigator.mediaDevices?.getUserMedia) {
      setError("المتصفح لا يدعم التسجيل الصوتي");
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      streamRef.current = stream;
      const mimeType = pickAudioMimeType((type: string) => typeof MediaRecorder !== "undefined" && MediaRecorder.isTypeSupported(type));
      const recorder = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream);
      chunksRef.current = [];
      recorder.ondataavailable = event => {
        if (event.data && event.data.size) chunksRef.current.push(event.data);
      };
      recorder.onstop = async () => {
        const recorded = Math.max(0.5, (Date.now() - startedAtRef.current) / 1000);
        const type = (recorder.mimeType || mimeType || "audio/webm").split(";")[0] || "audio/webm";
        const blob = new Blob(chunksRef.current, { type });
        cleanup();
        setBusy(true);
        try {
          const sizeError = validateAttachmentSize(blob.size);
          if (sizeError) throw new Error(sizeError);
          const dataUrl = await readAsDataUrl(blob);
          const parsed = base64FromDataUrl(dataUrl);
          if (pendingRef.current) URL.revokeObjectURL(pendingRef.current);
          const url = URL.createObjectURL(blob);
          pendingRef.current = url;
          setPending({
            item: {
              key: nextKey(),
              kind: "VOICE",
              mimeType: (parsed.mimeType || type).toLowerCase(),
              dataBase64: parsed.base64,
              durationSeconds: Math.round(recorded * 10) / 10
            },
            url
          });
          setPlaying(false);
          setElapsed(0);
          onPendingChange?.(true);
        } catch (cause) {
          setError(cause instanceof Error ? cause.message : "تعذر تجهيز التسجيل");
        } finally {
          setBusy(false);
          setSeconds(0);
        }
      };
      recorderRef.current = recorder;
      startedAtRef.current = Date.now();
      setSeconds(0);
      recorder.start();
      setRecording(true);
      timerRef.current = setInterval(() => {
        const elapsed = (Date.now() - startedAtRef.current) / 1000;
        setSeconds(elapsed);
        if (elapsed >= MAX_VOICE_SECONDS) stop();
      }, 250);
    } catch {
      cleanup();
      setRecording(false);
      setError("تعذر الوصول إلى الميكروفون. اسمح للمتصفح باستخدامه ثم أعد المحاولة.");
    }
  }

  if (pending) return <span className="tk-voice-preview">
    <button type="button" className="secondary-btn tk-tool" onClick={togglePlayback}>
      {playing ? "⏸ إيقاف" : "▶ تشغيل"}
    </button>
    <span className="tk-voice-time">{formatDuration(elapsed)} / {formatDuration(pending.item.durationSeconds ?? 0)}</span>
    <button type="button" className="secondary-btn tk-tool" onClick={() => { audioRef.current?.pause(); clearPending(); void start(); }}>
      ↺ إعادة تسجيل
    </button>
    <button type="button" className="primary-button tk-tool" disabled={disabled} onClick={commitPending}>
      إرسال
    </button>
    <audio
      ref={audioRef}
      src={pending.url}
      preload="metadata"
      hidden
      onTimeUpdate={event => setElapsed(event.currentTarget.currentTime)}
      onEnded={() => { setPlaying(false); setElapsed(0); }}
      onPause={() => setPlaying(false)}
    />
  </span>;

  return <span className="tk-recorder">
    <button
      type="button"
      className={"secondary-btn tk-tool" + (recording ? " tk-recording" : "")}
      disabled={disabled || busy}
      onClick={() => (recording ? stop() : void start())}
      title={recording ? "إيقاف التسجيل" : label}
    >
      {busy ? "جارٍ التجهيز..." : recording ? "⏹ إيقاف " + formatDuration(seconds) : label}
    </button>
    {error && <span className="form-hint tk-error">{error}</span>}
  </span>;
}

export function DraftStrip({ items, onRemove }: { items: DraftAttachment[]; onRemove: (key: string) => void }) {
  if (!items.length) return null;
  return <div className="tk-drafts">
    {items.map(item => <span className="tk-draft" key={item.key}>
      {item.kind === "PHOTO" && item.previewUrl
        ? <img src={item.previewUrl} alt="" />
        : <span className="tk-draft-voice">🎙️ {formatDuration(item.durationSeconds ?? 0)}</span>}
      <button type="button" className="tk-draft-remove" aria-label="إزالة" onClick={() => onRemove(item.key)}>×</button>
    </span>)}
  </div>;
}

export function MediaLightbox({ id, onClose }: { id: string; onClose: () => void }) {
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  return <div className="tk-lightbox" onClick={onClose} role="dialog" aria-label="صورة المهمة">
    <img src={attachmentUrl(id)} alt="" onClick={event => event.stopPropagation()} />
    <button type="button" className="secondary-btn" onClick={onClose}>إغلاق</button>
  </div>;
}

export function AttachmentGrid({ attachments, onOpen, onDelete }: {
  attachments: Attachment[];
  onOpen: (id: string) => void;
  onDelete?: (id: string) => void;
}) {
  const photos = attachments.filter(item => item.kind === "PHOTO");
  const voices = attachments.filter(item => item.kind === "VOICE");
  return <>
    {photos.length > 0 && <div className="tk-photo-grid">
      {photos.map(photo => <figure className="tk-photo" key={photo.id}>
        <button type="button" onClick={() => onOpen(photo.id)} title="عرض الصورة">
          <img src={attachmentUrl(photo.id)} alt={"صورة أضافها " + (photo.author_name ?? "")} loading="lazy" />
        </button>
        {onDelete && <button type="button" className="tk-photo-delete" aria-label="حذف الصورة" onClick={() => onDelete(photo.id)}>×</button>}
      </figure>)}
    </div>}
    {voices.length > 0 && <ul className="tk-voice-list">
      {voices.map(voice => <li key={voice.id}>
        <audio controls preload="metadata" src={attachmentUrl(voice.id)} />
        <div className="tk-voice-meta">
          <span className="tk-voice-duration">{formatDuration(voice.duration_seconds ?? 0)}</span>
          <span>{voice.author_name ?? ""}</span>
          <span>{new Date(voice.created_at).toLocaleString("ar-EG")}</span>
          {onDelete && <button type="button" className="secondary-btn tk-tool" onClick={() => onDelete(voice.id)}>حذف</button>}
        </div>
      </li>)}
    </ul>}
  </>;
}

export { mediaSummaryLabel };
