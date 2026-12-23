"use client";

import { useCallback, useEffect, useState } from "react";
import { api } from "../lib/api";
import { formatDuration } from "../lib/task-media.mjs";
import {
  AttachmentGrid,
  DraftStrip,
  MediaLightbox,
  PhotoPickerButton,
  VoiceRecorderButton,
  type Attachment,
  type DraftAttachment
} from "./task-media";

type ChatItem = {
  item_type: "COMMENT" | "MEDIA";
  id: string;
  text: string | null;
  created_at: string;
  author_username: string;
  author_name: string;
  attachments: Attachment[];
};

type Tab = "chat" | "files";

export function TaskWorkspace({ taskId, taskTitle, canPost, currentUsername, onClose, onChanged }: {
  taskId: string;
  taskTitle: string;
  canPost: boolean;
  currentUsername?: string;
  onClose: () => void;
  onChanged?: () => void;
}) {
  const [tab, setTab] = useState<Tab>("chat");
  const [items, setItems] = useState<ChatItem[]>([]);
  const [files, setFiles] = useState<Attachment[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [text, setText] = useState("");
  const [drafts, setDrafts] = useState<DraftAttachment[]>([]);
  const [sending, setSending] = useState(false);
  const [lightbox, setLightbox] = useState("");

  const loadChat = useCallback(async () => {
    const result = await api<{ data: ChatItem[] }>("/api/tasks/" + taskId + "/chat");
    setItems(result.data);
  }, [taskId]);

  const loadFiles = useCallback(async () => {
    const result = await api<{ data: Attachment[] }>("/api/tasks/" + taskId + "/media");
    setFiles(result.data);
  }, [taskId]);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError("");
    Promise.all([loadChat(), loadFiles()])
      .catch(cause => {
        if (!cancelled) setError(cause instanceof Error ? cause.message : "تعذر تحميل محادثة المهمة");
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [loadChat, loadFiles]);

  async function send() {
    const body = text.trim();
    if (!body && !drafts.length) return;
    setSending(true);
    setError("");
    try {
      await api("/api/tasks/" + taskId + "/chat", {
        method: "POST",
        body: JSON.stringify({
          text: body || undefined,
          attachments: drafts.map(draft => ({
            kind: draft.kind,
            mimeType: draft.mimeType,
            dataBase64: draft.dataBase64,
            durationSeconds: draft.durationSeconds,
            width: draft.width,
            height: draft.height
          }))
        })
      });
      setText("");
      setDrafts([]);
      await Promise.all([loadChat(), loadFiles()]);
      onChanged?.();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "تعذر إرسال الرسالة");
    } finally {
      setSending(false);
    }
  }

  async function sendVoice(item: DraftAttachment) {
    setSending(true);
    setError("");
    try {
      await api("/api/tasks/" + taskId + "/chat", {
        method: "POST",
        body: JSON.stringify({
          attachments: [{
            kind: item.kind,
            mimeType: item.mimeType,
            dataBase64: item.dataBase64,
            durationSeconds: item.durationSeconds,
            width: item.width,
            height: item.height
          }]
        })
      });
      await Promise.all([loadChat(), loadFiles()]);
      onChanged?.();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "تعذر إرسال التسجيل");
    } finally {
      setSending(false);
    }
  }

  async function addTaskMedia(list: DraftAttachment[]) {
    setError("");
    try {
      await api("/api/tasks/" + taskId + "/media", {
        method: "POST",
        body: JSON.stringify({
          attachments: list.map(draft => ({
            kind: draft.kind,
            mimeType: draft.mimeType,
            dataBase64: draft.dataBase64,
            durationSeconds: draft.durationSeconds,
            width: draft.width,
            height: draft.height
          }))
        })
      });
      await loadFiles();
      onChanged?.();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "تعذر إرفاق الملف بالمهمة");
    }
  }

  async function removeAttachment(id: string) {
    setError("");
    try {
      await api("/api/tasks/attachments/" + id, { method: "DELETE" });
      await Promise.all([loadChat(), loadFiles()]);
      onChanged?.();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "تعذر حذف المرفق");
    }
  }

  return <div className="modal-backdrop" onClick={onClose}>
    <div className="modal-card tk-modal" onClick={event => event.stopPropagation()}>
      <div className="card-header">
        <div>
          <h2 className="card-title">محادثة المهمة</h2>
          <div className="form-hint">{taskTitle}</div>
        </div>
        <button type="button" className="secondary-btn" onClick={onClose}>إغلاق</button>
      </div>

      <div className="tk-tabs" role="tablist">
        <button type="button" role="tab" aria-selected={tab === "chat"} className={tab === "chat" ? "primary-button" : "secondary-btn"} onClick={() => setTab("chat")}>المحادثة</button>
        <button type="button" role="tab" aria-selected={tab === "files"} className={tab === "files" ? "primary-button" : "secondary-btn"} onClick={() => setTab("files")}>صور وتسجيلات المهمة</button>
      </div>

      {error && <div className="alert error tk-modal-error">{error}</div>}

      {tab === "chat" && <>
        <div className="tk-thread">
          {loading && <div className="empty">جارٍ تحميل المحادثة...</div>}
          {!loading && !items.length && <div className="empty">لا توجد رسائل بعد. اكتب أول رسالة أو أرسل صورة.</div>}
          {items.map(item => {
            const mine = Boolean(currentUsername) && item.author_username === currentUsername;
            return <article className={"tk-bubble" + (mine ? " tk-bubble-mine" : "")} key={item.item_type + item.id}>
              <div className="tk-bubble-head">
                <strong>{item.author_name || item.author_username}</strong>
                <span>{new Date(item.created_at).toLocaleString("ar-EG")}</span>
              </div>
              {item.text && <p>{item.text}</p>}
              {item.attachments.length > 0 && <AttachmentGrid
                attachments={item.attachments}
                onOpen={setLightbox}
                onDelete={canPost ? removeAttachment : undefined}
              />}
            </article>;
          })}
        </div>

        {canPost && <form className="tk-composer" onSubmit={event => { event.preventDefault(); void send(); }}>
          <textarea
            value={text}
            onChange={event => setText(event.target.value)}
            rows={2}
            maxLength={4000}
            placeholder="اكتب رسالة، أو أرفق صورة أو تسجيلًا صوتيًا..."
          />
          <DraftStrip items={drafts} onRemove={key => setDrafts(list => list.filter(item => item.key !== key))} />
          <div className="tk-composer-actions">
            <div className="tk-tools">
              <PhotoPickerButton disabled={sending} onPicked={list => setDrafts(current => [...current, ...list].slice(0, 6))} />
              <VoiceRecorderButton disabled={sending} onRecorded={item => setDrafts(current => [...current, item].slice(0, 6))} onSend={item => void sendVoice(item)} />
            </div>
            <button className="primary-button" type="submit" disabled={sending || (!text.trim() && !drafts.length)}>
              {sending ? "جارٍ الإرسال..." : "إرسال"}
            </button>
          </div>
        </form>}
        {!canPost && <p className="form-hint tk-modal-error">يمكنك قراءة المحادثة، وإضافة رسائل تحتاج صلاحية التعليق على المهام.</p>}
      </>}

      {tab === "files" && <div className="tk-files">
        {loading && <div className="empty">جارٍ تحميل ملفات المهمة...</div>}
        {!loading && !files.length && <div className="empty">لا توجد صور أو تسجيلات مرفقة بالمهمة نفسها بعد.</div>}
        {files.length > 0 && <AttachmentGrid attachments={files} onOpen={setLightbox} onDelete={canPost ? removeAttachment : undefined} />}
        {canPost && <div className="tk-files-add">
          <PhotoPickerButton disabled={false} label="＋ صورة للمهمة" onPicked={list => void addTaskMedia(list)} />
          <VoiceRecorderButton disabled={false} label="＋ تسجيل للمهمة" onRecorded={item => void addTaskMedia([item])} onSend={item => void addTaskMedia([item])} />
        </div>}
        <p className="form-hint">تظهر هذه الصور والتسجيلات لكل من يرى المهمة، ومعها اسم من أضافها ووقت الإضافة.</p>
      </div>}

      {lightbox && <MediaLightbox id={lightbox} onClose={() => setLightbox("")} />}
    </div>
  </div>;
}

export { formatDuration };
