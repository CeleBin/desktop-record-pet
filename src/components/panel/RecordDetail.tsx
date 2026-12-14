import { NoteHistoryDialog } from "./NoteHistoryDialog";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import { convertFileSrc } from "@tauri-apps/api/core";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { useTocResize } from "../../lib/useTocResize";
import { extractMarkdownToc } from "../../lib/markdownToc";

import { addAttachmentsToRecord, getRecordDetail, runAiTask, saveClipboardImage, setRecordTags } from "../../lib/tauri";
import { useLearningCoachStore } from "../../store/learningCoach";
import { useRecordsStore } from "../../store/records";
import { useTagsStore } from "../../store/tags";
import type {
  AiResultItem,
  LearningAnalysisResult,
  RecordWithRelations,
  RepeatRule,
  TaskPriority,
  TaskStatus,
  UpdateRecordRequest,
} from "../../types";
import { formatRepeatRule, parseRepeatRule } from "../../types";
import { DatePicker } from "../todo/DatePicker";
import { RepeatOption, WeeklyRepeatOption } from "../todo/RepeatRuleOptions";
import { MarkdownEditor, isBlankMarkdown } from "./MarkdownEditor";

interface RecordDetailProps {
  record: RecordWithRelations | null;
  loading: boolean;
  onUpdate: (id: string, update: UpdateRecordRequest) => Promise<void>;
  onConvertToTask: (recordId: string) => Promise<void>;
  onUpdateTaskStatus: (taskId: string, status: TaskStatus, recordId: string) => Promise<void>;
  onUpdateTaskPriority: (taskId: string, priority: TaskPriority, recordId: string) => Promise<void>;
  onUpdateDueAt: (recordId: string, taskId: string, dueAt: string | null) => Promise<void>;
  onUpdateRepeatRule: (taskId: string, repeatRule: string | null) => Promise<void>;
  onDelete: (id: string) => void;
  onBackToGraph?: () => void;
  graphReturnLabel?: string;
  growthPreviewEnabled: boolean;
}

const TYPE_LABELS: Record<string, string> = {
  note: "笔记",
  task: "待办",
};

const STATUS_LABELS: Record<string, string> = {
  active: "活跃",
  archived: "已归档",
};

const SOURCE_LABELS: Record<string, string> = {
  "quick-text": "文字速记",
  "built-in-screenshot": "截图收录",
  "drag-drop": "拖拽导入",
  "clipboard-paste": "剪贴板粘贴",
  "file-picker": "文件选择",
};

const MIN_PREVIEW_ZOOM = 0.5;
const MAX_PREVIEW_ZOOM = 3;
const PREVIEW_ZOOM_STEP = 0.25;

interface PreviewOffset {
  x: number;
  y: number;
}

export function clampPreviewZoom(zoom: number): number {
  return Math.min(MAX_PREVIEW_ZOOM, Math.max(MIN_PREVIEW_ZOOM, zoom));
}

export function updatePreviewOffset(
  offset: PreviewOffset,
  delta: PreviewOffset,
): PreviewOffset {
  return { x: offset.x + delta.x, y: offset.y + delta.y };
}

export function getDocumentSaveStatus({
  titleDraft,
  savedTitle,
  contentDraft,
  savedContent,
}: {
  titleDraft: string;
  savedTitle: string;
  contentDraft: string;
  savedContent: string;
}): string {
  return titleDraft.trim() !== savedTitle.trim() || contentDraft.trim() !== savedContent.trim()
    ? "有未保存更改"
    : "所有更改已保存";
}

export function shouldFlushRichEditorForRecord(
  richEditorRecordId: string | null,
  targetRecordId: string,
): boolean {
  return richEditorRecordId === targetRecordId;
}

export function shouldMountRichEditorForRecord(
  draftRecordId: string | null,
  recordId: string,
): boolean {
  return draftRecordId === recordId;
}

export function getRecordDetailInstanceKey(recordId: string | null): string {
  return recordId ?? "empty-record";
}

export function getTocHeadingSelector(richHeadingCount: number): string {
  return richHeadingCount > 0
    ? '[data-content-type="heading"] h1, [data-content-type="heading"] h2, [data-content-type="heading"] h3'
    : "h1, h2, h3";
}

export function getTocEntryIndent(level: number, minimumLevel: number): number {
  return Math.max(0, level - minimumLevel) * 12 + 4;
}

export async function saveDocumentWithLatestMarkdown(
  flush: (() => Promise<string>) | null,
  persist: (markdown?: string) => Promise<void>,
): Promise<void> {
  await persist(await flush?.());
}

export function createDocumentWriteQueue() {
  let generation = 0;
  let tail: Promise<void> = Promise.resolve();
  return {
    beginSession: () => ++generation,
    invalidate: () => ++generation,
    enqueue: (session: number, write: () => Promise<void>): Promise<boolean> => {
      const result = tail.then(async () => {
        if (session !== generation) return false;
        await write();
        return true;
      });
      tail = result.then(() => undefined, () => undefined);
      return result;
    },
    settle: () => tail,
  };
}

const TASK_PRIORITY_OPTIONS: { label: string; value: TaskPriority; activeClasses: string; dot: string }[] = [
  { label: "P0", value: "high", activeClasses: "bg-danger/20 text-danger ring-1 ring-danger/30", dot: "bg-danger" },
  { label: "P1", value: "medium", activeClasses: "bg-primary/20 text-primary ring-1 ring-primary/30", dot: "bg-primary" },
  { label: "P2", value: "low", activeClasses: "bg-secondary/20 text-secondary ring-1 ring-secondary/30", dot: "bg-secondary" },
];

const KNOWLEDGE_STATUS_LABELS: Record<string, string> = {
  candidate: "待确认",
  understanding: "初步理解",
  mastered: "已掌握",
  awareness: "待确认",
  rejected: "不是知识点",
};

interface EffectiveKnowledgeTopic {
  key: string;
  topicId: string | null;
  name: string;
  rawStatus: string;
  masteryLevel: string;
  summary: string;
  evidenceText: string;
  canPromote: boolean;
}

interface PersistedLearningAnalysisEntry {
  ai: AiResultItem;
  result: LearningAnalysisResult;
}

function formatDateTime(iso: string): string {
  try {
    const d = new Date(iso);
    return d.toLocaleString("zh-CN", {
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return iso;
  }
}

/**
 * 将 "YYYY-MM-DD" 字符串解析为中文本地化显示，附带颜色编码。
 * - 已过期：玫瑰色（text-danger）
 * - 今天/3天内：琥珀色（text-primary）
 * - 未来：默认灰色（text-text0）
 */
function getDueDisplay(dueAt: string | null): { display: string; className: string } | null {
  if (!dueAt) return null;
  const dueDate = new Date(dueAt);
  if (isNaN(dueDate.getTime())) return null;
  const m = dueDate.getMonth() + 1;
  const d = dueDate.getDate();
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const diffTime = dueDate.getTime() - today.getTime();
  const diffDays = Math.round(diffTime / (1000 * 60 * 60 * 24));
  const dateStr = `${m}月${d}日`;

  if (diffDays < 0) return { display: `${dateStr} · 已过期`, className: "text-danger" };
  if (diffDays === 0) return { display: `${dateStr} · 今天到期`, className: "text-primary" };
  if (diffDays <= 3) return { display: `${dateStr} · ${diffDays}天后`, className: "text-primary" };
  return { display: `${dateStr} · ${diffDays}天后`, className: "text-text0" };
}

function normalizeTopicName(name: string): string {
  return name.trim().toLocaleLowerCase();
}

function isLearningAnalysisResult(value: unknown): value is LearningAnalysisResult {
  if (!value || typeof value !== "object") return false;

  const candidate = value as Record<string, unknown>;
  if (typeof candidate.summary !== "string") return false;
  if (!Array.isArray(candidate.knowledge_points)) return false;
  if (!Array.isArray(candidate.questions_for_user)) return false;
  if (!Array.isArray(candidate.suggested_memory_updates)) return false;

  return candidate.knowledge_points.every((point) => {
    if (!point || typeof point !== "object") return false;
    const item = point as Record<string, unknown>;
    return (
      typeof item.name === "string"
      && typeof item.confidence === "number"
      && typeof item.example_from_note === "string"
    );
  }) && candidate.questions_for_user.every((question) => typeof question === "string")
    && candidate.suggested_memory_updates.every((update) => {
      if (!update || typeof update !== "object") return false;
      const item = update as Record<string, unknown>;
      return (
        typeof item.topic === "string"
        && typeof item.mastery_level === "string"
        && typeof item.evidence === "string"
      );
    });
}

function parseLearningAnalysisResult(raw: string | null | undefined): LearningAnalysisResult | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return isLearningAnalysisResult(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Custom URL transform for ReactMarkdown. Allows standard web protocols and
 * Tauri asset URLs through, converts local filesystem paths (Windows `C:\…`
 * or `C:/…`) to Tauri asset URLs via convertFileSrc, and strips everything
 * else (security: prevents javascript: URLs etc.).
 */
const markdownUrlTransform = (url: string): string => {
  if (/^(https?:|data:|blob:|asset:|mailto:|tel:)/i.test(url)) {
    return url;
  }
  if (/^[a-zA-Z]:[\\/]/.test(url)) {
    return convertFileSrc(url);
  }
  return "";
};

/** Convert an image Blob to raw RGBA pixel data + dimensions via a canvas. */
function blobToRgba(blob: Blob): Promise<{ rgba: Uint8Array; width: number; height: number }> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      const canvas = document.createElement("canvas");
      canvas.width = img.naturalWidth;
      canvas.height = img.naturalHeight;
      const ctx = canvas.getContext("2d");
      if (!ctx) {
        reject(new Error("Failed to get 2d canvas context"));
        return;
      }
      ctx.drawImage(img, 0, 0);
      const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
      resolve({ rgba: new Uint8Array(imageData.data.buffer), width: canvas.width, height: canvas.height });
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error("Failed to load pasted image"));
    };
    img.src = url;
  });
}

// ── Markdown helpers ────────────────────────────────────────────────

const MAX_MARKDOWN_CODE_HEIGHT = 500;

function ReadOnlyMarkdownCodeBlock({ children }: { children?: ReactNode }) {
  const preRef = useRef<HTMLPreElement>(null);
  const [isOverflowing, setIsOverflowing] = useState(false);
  const [expanded, setExpanded] = useState(false);

  useEffect(() => {
    const pre = preRef.current;
    if (!pre) return;

    let frame = 0;
    let active = true;
    const measureOverflow = () => {
      frame = 0;
      if (!active) return;
      const overflowing = pre.scrollHeight > MAX_MARKDOWN_CODE_HEIGHT;
      setIsOverflowing(overflowing);
      if (!overflowing) setExpanded(false);
    };
    const scheduleMeasure = () => {
      if (!active || frame) return;
      frame = window.requestAnimationFrame(measureOverflow);
    };

    const resizeObserver = new ResizeObserver(scheduleMeasure);
    resizeObserver.observe(pre);
    const code = pre.querySelector("code");
    if (code) resizeObserver.observe(code);
    const contentObserver = new MutationObserver(scheduleMeasure);
    contentObserver.observe(pre, {
      childList: true,
      characterData: true,
      subtree: true,
    });
    scheduleMeasure();
    void document.fonts.ready.then(scheduleMeasure);

    return () => {
      active = false;
      window.cancelAnimationFrame(frame);
      resizeObserver.disconnect();
      contentObserver.disconnect();
    };
  }, [children]);

  return (
    <div className="markdown-code-block">
      <div className="markdown-code-toolbar" hidden={!isOverflowing}>
        <button
          type="button"
          className="markdown-code-expand"
          aria-expanded={expanded}
          onClick={() => {
            if (preRef.current) preRef.current.scrollTop = 0;
            setExpanded((value) => !value);
          }}
        >
          {expanded ? "收起" : "展开"}
        </button>
      </div>
      <pre ref={preRef} className={expanded ? "is-expanded" : undefined}>
        {children}
      </pre>
    </div>
  );
}

// ── Component ───────────────────────────────────────────────────────

export function RecordDetail({
  record,
  loading,
  onUpdate,
  onConvertToTask,
  onUpdateTaskStatus,
  onUpdateTaskPriority,
  onUpdateDueAt,
  onUpdateRepeatRule,
  onDelete,
  onBackToGraph,
  graphReturnLabel = "查看知识图谱",
  growthPreviewEnabled,
}: RecordDetailProps) {
  const [editingTitle, setEditingTitle] = useState(false);
  const [historyEpoch, setHistoryEpoch] = useState(0);
  const [editingContent, setEditingContent] = useState(false);
  const [draftRecordId, setDraftRecordId] = useState<string | null>(null);
  const [titleDraft, setTitleDraft] = useState("");
  const [contentDraft, setContentDraft] = useState("");
  const [isSavingContent, setIsSavingContent] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [converting, setConverting] = useState(false);
  const [updatingStatus, setUpdatingStatus] = useState(false);
  const [showDatePicker, setShowDatePicker] = useState(false);
  const [showRepeatPicker, setShowRepeatPicker] = useState(false);
  const [aiAnalyzing, setAiAnalyzing] = useState(false);
  const [aiError, setAiError] = useState<string | null>(null);
  const [latestAiResult, setLatestAiResult] = useState<LearningAnalysisResult | null>(null);
  //全屏预览窗口
  const [previewSrc, setPreviewSrc] = useState<string | null>(null);
  const [previewZoom, setPreviewZoom] = useState(1);
  const [previewOffset, setPreviewOffset] = useState<PreviewOffset>({ x: 0, y: 0 });
  const [isPreviewDragging, setIsPreviewDragging] = useState(false);
  const previewDragRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    startOffset: PreviewOffset;
  } | null>(null);
  const openPreview = useCallback((src: string) => {
    setPreviewSrc(src);
    setPreviewZoom(1);
    setPreviewOffset({ x: 0, y: 0 });
  }, []);
  const aiSectionRef = useRef<HTMLElement | null>(null);

  // ── TOC rail width (persisted, clamped px resize) ──
  const { width: tocWidth, startResize: startTocResize, resetWidth: resetTocWidth } =
    useTocResize();

  const { selectRecord, hydrateRecord } = useRecordsStore();
  const startLearningSession = useLearningCoachStore((state) => state.startSession);
  const allTags = useTagsStore((s) => s.tags);

  // ── Tag management ──
  const [showTagPopover, setShowTagPopover] = useState(false);
  const tagPopoverRef = useRef<HTMLDivElement>(null);

  // Close tag popover on outside click
  useEffect(() => {
    if (!showTagPopover) return;
    const handler = (e: MouseEvent) => {
      if (tagPopoverRef.current && !tagPopoverRef.current.contains(e.target as Node)) {
        setShowTagPopover(false);
      }
    };
    document.addEventListener("mousedown", handler);
    return () => document.removeEventListener("mousedown", handler);
  }, [showTagPopover]);

  const recordTagIds = useMemo(
    () => new Set(record?.tags.map((t) => t.id) ?? []),
    [record?.tags],
  );

  const effectiveKnowledgeTopics = useMemo<EffectiveKnowledgeTopic[]>(
    () => (record?.knowledge_topics ?? []).map((topic) => ({
      key: `${topic.topic_id}-${topic.updated_at}`,
      topicId: topic.topic_id,
      name: topic.name,
      rawStatus: topic.mastery_level,
      masteryLevel: KNOWLEDGE_STATUS_LABELS[topic.mastery_level] ?? topic.mastery_level,
      summary: topic.summary,
      evidenceText: topic.evidence_text,
      canPromote: topic.mastery_level === "candidate",
    })),
    [record?.knowledge_topics],
  );

  const knowledgeTopicByName = useMemo(() => {
    const map = new Map<string, EffectiveKnowledgeTopic>();
    effectiveKnowledgeTopics.forEach((topic) => {
      map.set(normalizeTopicName(topic.name), topic);
    });
    return map;
  }, [effectiveKnowledgeTopics]);

  const { persistedLearningAnalysisEntries, legacyAiResults } = useMemo(() => {
    const entries: PersistedLearningAnalysisEntry[] = [];
    const legacy: AiResultItem[] = [];

    for (const ai of record?.ai_results ?? []) {
      const parsed = parseLearningAnalysisResult(ai.research_result);
      if (parsed) {
        entries.push({ ai, result: parsed });
      } else {
        legacy.push(ai);
      }
    }

    return {
      persistedLearningAnalysisEntries: entries,
      legacyAiResults: legacy,
    };
  }, [record?.ai_results]);

  const visibleLatestAiResult = useMemo(() => {
    if (!latestAiResult) return null;
    return persistedLearningAnalysisEntries.length === 0 ? latestAiResult : null;
  }, [latestAiResult, persistedLearningAnalysisEntries.length]);

  const availableTags = useMemo(
    () => allTags.filter((t) => !recordTagIds.has(t.id)),
    [allTags, recordTagIds],
  );

  const handleRemoveTag = useCallback(
    async (tagId: string) => {
      if (!record) return;
      const newIds = (record.tags ?? [])
        .filter((t) => t.id !== tagId)
        .map((t) => t.id);
      try {
        await setRecordTags(record.id, newIds);
        await selectRecord(record.id);
      } catch {
        // error handled elsewhere
      }
    },
    [record, selectRecord],
  );

  const handleAddTag = useCallback(
    async (tagId: string) => {
      if (!record) return;
      const newIds = [...(record.tags ?? []).map((t) => t.id), tagId];
      try {
        await setRecordTags(record.id, newIds);
        await selectRecord(record.id);
        setShowTagPopover(false);
      } catch {
        // error handled elsewhere
      }
    },
    [record, selectRecord],
  );

  const titleRef = useRef<HTMLInputElement>(null);

  // ── Auto-save infrastructure ──────────────────────────────────────
  // The auto-save system works as follows:
  // 1. While editing, a debounced effect watches `contentDraft` / `titleDraft`.
  //    When they diverge from the last persisted value, a pending save is
  //    recorded in a ref and a 1.2s timer is started.
  // 2. If the timer fires, the pending save is flushed to the backend.
  // 3. If the user switches records, navigates away (unmount), or manually
  //    clicks 保存/完成, the pending save is flushed immediately so no edits
  //    are lost.
  // `draftRecordIdRef` tracks which record the current draft belongs to —
  // this prevents a stale draft from being saved onto the wrong record after
  // the user switches selection.

  // The record id the current draft belongs to (null = no active draft).
  const draftRecordIdRef = useRef<string | null>(null);
  // Pending content save awaiting debounce flush or explicit flush.
  const pendingContentSaveRef = useRef<{ recordId: string; content: string } | null>(null);
  // Last content successfully persisted (trimmed). Prevents redundant saves
  // and feedback loops.
  const lastSavedContentRef = useRef<string>("");
  const flushRichEditorRef = useRef<(() => Promise<string>) | null>(null);
  const richEditorRecordIdRef = useRef<string | null>(null);
  const contentSaveInFlightRef = useRef(false);
  const writeQueueRef = useRef(createDocumentWriteQueue());
  const editSessionRef = useRef(0);

  // Mirror titleDraft for use in async flush callbacks.
  const titleDraftRef = useRef("");
  useEffect(() => {
    titleDraftRef.current = titleDraft;
  }, [titleDraft]);
  const pendingTitleSaveRef = useRef<{ recordId: string; title: string } | null>(null);
  const lastSavedTitleRef = useRef<string>("");

  // Flush a single pending content save. Reads from ref → safe to call from
  // any effect cleanup or callback without stale-closure issues.
  const flushContentSave = useCallback(async () => {
    const pending = pendingContentSaveRef.current;
    if (!pending) return;
    pendingContentSaveRef.current = null;
    if (draftRecordIdRef.current !== pending.recordId) return;
    const trimmed = pending.content.trim();
    if (trimmed === lastSavedContentRef.current.trim()) return;
    try {
      const applied = await writeQueueRef.current.enqueue(editSessionRef.current, async () => {
        await onUpdate(pending.recordId, { content: trimmed });
      });
      if (applied) lastSavedContentRef.current = trimmed;
    } catch {
      pendingContentSaveRef.current = pending;
    }
  }, [onUpdate]);

  // Flush a single pending title save.
  const flushTitleSave = useCallback(async () => {
    const pending = pendingTitleSaveRef.current;
    if (!pending) return;
    pendingTitleSaveRef.current = null;
    if (draftRecordIdRef.current !== pending.recordId) return;
    const trimmed = pending.title.trim();
    if (trimmed === lastSavedTitleRef.current.trim()) return;
    try {
      const applied = await writeQueueRef.current.enqueue(editSessionRef.current, async () => {
        await onUpdate(pending.recordId, { title: trimmed });
      });
      if (applied) lastSavedTitleRef.current = trimmed;
    } catch {
      pendingTitleSaveRef.current = pending;
    }
  }, [onUpdate]);

  // Points at whichever markdown container is currently rendered (view body or
  // edit preview). Used by the TOC to locate heading elements for scroll jumps.
  const markdownContainerRef = useRef<HTMLDivElement>(null);

  const mdComponents = useMemo(
    () => ({
      h1: ({ children }: { children?: ReactNode }) => (
        <h1 className="scroll-mt-4">{children}</h1>
      ),
      h2: ({ children }: { children?: ReactNode }) => (
        <h2 className="scroll-mt-4">{children}</h2>
      ),
      h3: ({ children }: { children?: ReactNode }) => (
        <h3 className="scroll-mt-4">{children}</h3>
      ),
      h4: ({ children }: { children?: ReactNode }) => (
        <h4 className="scroll-mt-4">{children}</h4>
      ),
      p: ({ children }: { children?: ReactNode }) => <p>{children}</p>,
      ul: ({ children }: { children?: ReactNode }) => (
        <ul className="list-disc">{children}</ul>
      ),
      ol: ({ children }: { children?: ReactNode }) => (
        <ol className="list-decimal">{children}</ol>
      ),
      li: ({ children }: { children?: ReactNode }) => <li>{children}</li>,
      a: ({ children, href }: { children?: ReactNode; href?: string }) => (
        <a
          href={href}
          target="_blank"
          rel="noreferrer"
          onClick={(e) => e.stopPropagation()}
        >
          {children}
        </a>
      ),
      blockquote: ({ children }: { children?: ReactNode }) => (
        <blockquote>{children}</blockquote>
      ),
      code: ({
        className,
        children,
      }: {
        className?: string;
        children?: ReactNode;
      }) => {
        const isBlock = /language-/.test(className ?? "");
        if (isBlock) {
          return <code className={className}>{children}</code>;
        }
        return <code>{children}</code>;
      },
      pre: ({ children }: { children?: ReactNode }) => (
        <ReadOnlyMarkdownCodeBlock>{children}</ReadOnlyMarkdownCodeBlock>
      ),
      table: ({ children }: { children?: ReactNode }) => (
        <div className="overflow-x-auto">
          <table>{children}</table>
        </div>
      ),
      th: ({
        children,
        style,
      }: {
        children?: ReactNode;
        style?: CSSProperties;
      }) => (
        <th style={style} className="text-left">
          {children}
        </th>
      ),
      td: ({
        children,
        style,
      }: {
        children?: ReactNode;
        style?: CSSProperties;
      }) => (
        <td style={style} className="text-left">
          {children}
        </td>
      ),
      hr: () => <hr />,
      img: ({ src, alt }: { src?: string; alt?: string }) => {
        if (!src) return null;
        const resolved = /^(https?:|data:|asset:|blob:)/i.test(src)
          ? src
          : convertFileSrc(src);
        if (!resolved) return null;
        return (
          <img
            src={resolved}
            alt={alt}
            onClick={() => openPreview(resolved)}
            className="max-h-96 cursor-zoom-in"
          />
        );
      },
    }),
    [openPreview],
  );

  // TOC source — draft while editing, final content while viewing
  const tocSource = editingContent ? contentDraft : (record?.content ?? "");
  const toc = useMemo(() => extractMarkdownToc(tocSource), [tocSource]);
  const tocMinimumLevel = toc.length > 0 ? Math.min(...toc.map((entry) => entry.level)) : 1;

  const scrollToHeading = useCallback((entryIndex: number) => {
    const container = markdownContainerRef.current;
    const entry = toc[entryIndex];
    if (!container || !entry) return;

    const richHeadings = container.querySelectorAll('[data-content-type="heading"]');
    const headings = Array.from(
      container.querySelectorAll<HTMLElement>(getTocHeadingSelector(richHeadings.length)),
    );
    const normalize = (text: string | null) =>
      (text ?? "").replace(/\u200b/g, "").replace(/\s+/g, " ").trim();
    const entryText = normalize(entry.text);
    const duplicateIndex = toc
      .slice(0, entryIndex)
      .filter((previous) => previous.level === entry.level && normalize(previous.text) === entryText)
      .length;
    const matchingHeadings = headings.filter((heading) =>
      Number(heading.tagName.slice(1)) === entry.level && normalize(heading.textContent) === entryText,
    );
    const visibleHeadings = headings.filter((heading) => normalize(heading.textContent) !== "");
    const target = matchingHeadings[duplicateIndex] ?? visibleHeadings[entryIndex];

    target?.scrollIntoView({ behavior: "smooth", block: "start" });
  }, [toc]);

  // Keep lastSaved* refs in sync with the record from the server.
  useEffect(() => {
    lastSavedContentRef.current = record?.content ?? "";
    lastSavedTitleRef.current = record?.title ?? "";
  }, [record?.id, record?.content, record?.title]);

  // Debounced auto-save for content while editing.
  useEffect(() => {
    if (!editingContent || !record) return;
    // Only auto-save if the draft belongs to the currently selected record.
    if (draftRecordIdRef.current !== record.id) return;
    const draft = contentDraft;
    // Safety net: never auto-save an empty draft over a non-empty saved
    // document. An empty serialization usually means the editor failed to
    // hydrate/parse the document, not that the user deleted everything.
    // A draft holding only blank-line markers (U+200B) is equally empty.
    if (
      isBlankMarkdown(draft) &&
      lastSavedContentRef.current.trim() !== ""
    ) {
      console.warn(
        "[RecordDetail] Blocked empty auto-save for record",
        record.id,
        "(saved content is non-empty)",
      );
      pendingContentSaveRef.current = null;
      return;
    }
    if (draft.trim() === lastSavedContentRef.current.trim()) {
      pendingContentSaveRef.current = null;
      return;
    }
    pendingContentSaveRef.current = { recordId: record.id, content: draft };
    const timer = setTimeout(() => {
      void flushContentSave();
    }, 1200);
    return () => clearTimeout(timer);
  }, [editingContent, contentDraft, record, flushContentSave]);

  // Debounced auto-save for title while editing.
  useEffect(() => {
    if ((!editingTitle && !editingContent) || !record) return;
    if (draftRecordIdRef.current !== record.id) return;
    const draft = titleDraft;
    if (draft.trim() === lastSavedTitleRef.current.trim()) {
      pendingTitleSaveRef.current = null;
      return;
    }
    pendingTitleSaveRef.current = { recordId: record.id, title: draft };
    const timer = setTimeout(() => {
      void flushTitleSave();
    }, 800);
    return () => clearTimeout(timer);
  }, [editingTitle, titleDraft, record, flushTitleSave]);

  // When the selected record changes, flush any pending draft for the OLD
  // record before resetting editing state. Also invalidate the draft so the
  // auto-save effect doesn't fire against the new record with stale content.
  useEffect(() => {
    void flushContentSave();
    void flushTitleSave();
    draftRecordIdRef.current = null;
    setDraftRecordId(null);
    pendingContentSaveRef.current = null;
    pendingTitleSaveRef.current = null;
    setEditingTitle(false);
    setShowDatePicker(false);
    setShowRepeatPicker(false);
    if (record) {
      editSessionRef.current = writeQueueRef.current.beginSession();
      draftRecordIdRef.current = record.id;
      setDraftRecordId(record.id);
      setContentDraft(record.content ?? "");
      setTitleDraft(record.title ?? "");
      setEditingContent(true);
    } else {
      setDraftRecordId(null);
      setEditingContent(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [record?.id, onUpdate]);

  // Flush pending saves on unmount (e.g. navigating to settings / closing panel)
  useEffect(() => {
    return () => {
      void flushRichEditorRef.current?.().then((markdown) => {
        const recordId = draftRecordIdRef.current;
        if (!recordId) return;
        if (
          isBlankMarkdown(markdown ?? "") &&
          lastSavedContentRef.current.trim() !== ""
        ) {
          console.warn(
            "[RecordDetail] Blocked empty unmount flush for record",
            recordId,
            "(saved content is non-empty)",
          );
          return;
        }
        pendingContentSaveRef.current = { recordId, content: markdown };
        void flushContentSave();
      });
      void flushContentSave();
      void flushTitleSave();
    };
  }, [flushContentSave, flushTitleSave]);

  // Focus when entering edit mode
  useEffect(() => {
    if (editingTitle && titleRef.current) {
      titleRef.current.focus();
      titleRef.current.select();
    }
  }, [editingTitle]);

  const startEditTitle = useCallback(() => {
    draftRecordIdRef.current = record?.id ?? null;
    if (!record?.title) {
      setTitleDraft("");
    } else {
      setTitleDraft(record.title);
    }
    setEditingTitle(true);
  }, [record]);

  const startEditContent = useCallback(() => {
    editSessionRef.current = writeQueueRef.current.beginSession();
    draftRecordIdRef.current = record?.id ?? null;
    setDraftRecordId(record?.id ?? null);
    if (!record?.content) {
      setContentDraft("");
    } else {
      setContentDraft(record.content);
    }
    setTitleDraft(record?.title ?? "");
    setEditingContent(true);
  }, [record]);

  const saveTitle = useCallback(async () => {
    if (!record) return;
    setEditingTitle(false);
    const trimmed = titleDraft.trim();
    if (trimmed === lastSavedTitleRef.current.trim()) return;
    pendingTitleSaveRef.current = null;
    await onUpdate(record.id, {
      title: trimmed,
    });
    lastSavedTitleRef.current = trimmed;
  }, [record, titleDraft, onUpdate]);

  const saveContent = useCallback(async (latestContent?: string) => {
    if (!record || contentSaveInFlightRef.current) return;
    contentSaveInFlightRef.current = true;
    setIsSavingContent(true);
    setSaveError(null);
    const trimmed = (latestContent ?? contentDraft).trim();
    const trimmedTitle = titleDraft.trim();
    try {
      if (trimmed !== lastSavedContentRef.current.trim()) {
        pendingContentSaveRef.current = null;
        const applied = await writeQueueRef.current.enqueue(editSessionRef.current, async () => {
          await onUpdate(record.id, { content: trimmed });
        });
        if (applied) lastSavedContentRef.current = trimmed;
      }
      if (trimmedTitle !== lastSavedTitleRef.current.trim()) {
        pendingTitleSaveRef.current = null;
        const applied = await writeQueueRef.current.enqueue(editSessionRef.current, async () => {
          await onUpdate(record.id, { title: trimmedTitle });
        });
        if (applied) lastSavedTitleRef.current = trimmedTitle;
      }
      // Rich text is the default document surface; saving must not throw the
      // user back into a separate read-only state.
    } catch {
      setSaveError("保存失败，请重试。");
    } finally {
      contentSaveInFlightRef.current = false;
      setIsSavingContent(false);
    }
  }, [record, contentDraft, titleDraft, onUpdate]);

  const saveDocument = useCallback(async () => {
    await saveDocumentWithLatestMarkdown(flushRichEditorRef.current, saveContent);
  }, [saveContent]);

  // Register on-disk image file paths in the DB and return convertFileSrc
  // URLs for the newly-added images. Caller (MarkdownEditor) handles
  // insertion into the editor.
  const registerImagePaths = useCallback(
    async (paths: string[]): Promise<string[]> => {
      if (!record || paths.length === 0) return [];
      await addAttachmentsToRecord(record.id, paths);
      const updated = await getRecordDetail(record.id);
      const oldIds = new Set(record.attachments.map((a) => a.id));
      const newAttachments = updated.attachments.filter(
        (a) => !oldIds.has(a.id) && (a.file_type === "image" || a.file_type === "screenshot"),
      );
      await selectRecord(record.id);
      // Store convertFileSrc URLs (http://asset.localhost/...) in the
      // markdown so ReactMarkdown's default urlTransform doesn't strip them
      // and the img renderer can display them directly.
      return newAttachments.map((a) => convertFileSrc(a.local_path));
    },
    [record, selectRecord],
  );

  // Save a pasted image blob (clipboard) to disk + DB and return its
  // convertFileSrc URL. Used by MarkdownEditor for Ctrl+V image paste in
  // both WYSIWYG (via BlockNote's uploadFile) and source mode (textarea
  // onPaste).
  const registerImageBlob = useCallback(
    async (file: File): Promise<string> => {
      if (!record) throw new Error("no active record");
      const { rgba, width, height } = await blobToRgba(file);
      const tempPath = await saveClipboardImage(Array.from(rgba), width, height);
      const [url] = await registerImagePaths([tempPath]);
      if (!url) throw new Error("image registration failed");
      return url;
    },
    [record, registerImagePaths],
  );

  const handleConvertToTask = useCallback(async () => {
    if (!record || converting) return;
    setConverting(true);
    try {
      await onConvertToTask(record.id);
    } finally {
      setConverting(false);
    }
  }, [record, converting, onConvertToTask]);

  const handleUpdateStatus = useCallback(
    async (status: TaskStatus) => {
      if (!record?.task || updatingStatus) return;
      if (record.task.task_status === status) return; // No-op if same status
      setUpdatingStatus(true);
      try {
        await onUpdateTaskStatus(record.task.id, status, record.id);
      } finally {
        setUpdatingStatus(false);
      }
    },
    [record, updatingStatus, onUpdateTaskStatus],
  );

  const handleUpdatePriority = useCallback(
    async (priority: TaskPriority) => {
      if (!record?.task || updatingStatus) return;
      if (record.task.priority === priority) return;
      setUpdatingStatus(true);
      try {
        await onUpdateTaskPriority(record.task.id, priority, record.id);
      } finally {
        setUpdatingStatus(false);
      }
    },
    [record, updatingStatus, onUpdateTaskPriority],
  );

  const handleUpdateDueAt = useCallback(
    async (dueAt: string | null) => {
      if (!record?.task) return;
      await onUpdateDueAt(record.id, record.task.id, dueAt);
    },
    [record, onUpdateDueAt],
  );

  const handleUpdateRepeatRule = useCallback(
    async (repeatRule: string | null) => {
      if (!record?.task) return;
      await onUpdateRepeatRule(record.task.id, repeatRule);
    },
    [record, onUpdateRepeatRule],
  );

  const handleTriggerAi = useCallback(async () => {
    if (!record || aiAnalyzing) return;
    setAiAnalyzing(true);
    setAiError(null);
    try {
      const taskRun = await runAiTask({
        taskType: "learning_analysis",
        payload: {
          recordId: record.id,
          includeRelatedTasks: true,
          interactionMode: "prepare",
        },
      });

      if (taskRun.result_json) {
        const parsed = parseLearningAnalysisResult(taskRun.result_json);
        setLatestAiResult(parsed);
      } else {
        setLatestAiResult(null);
      }

      // Re-fetch detail to get fresh ai_results, but hydrate directly so the
      // current detail pane updates immediately without relying on selection churn.
      const updated = await getRecordDetail(record.id);
      hydrateRecord(updated);
      requestAnimationFrame(() => {
        aiSectionRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
      });
    } catch (error) {
      setAiError(error instanceof Error ? error.message : String(error));
    } finally {
      setAiAnalyzing(false);
    }
  }, [record, aiAnalyzing, hydrateRecord]);

  const handleStartLearningSession = useCallback((
    topicId: string,
    topicName: string,
    summary: string,
    evidenceText: string,
    noteExample: string | null,
    questions: string[],
  ) => {
    if (!record) return;
    const openingQuestion = questions[0]
      ?? `你可以先用自己的话说说，你现在怎么理解“${topicName}”？`;
    startLearningSession({
      id: `${record.id}:${topicId}:${Date.now()}`,
      topicId,
      topicName,
      sourceRecordId: record.id,
      sourceRecordTitle: record.title ?? null,
      summary,
      evidenceText,
      noteExample,
      suggestedQuestions: questions,
      messages: [
        {
          role: "assistant",
          content: `我想和你聊聊“${topicName}”。${openingQuestion}`,
        },
      ],
      createdAt: new Date().toISOString(),
      status: "active",
    });
  }, [record, startLearningSession]);

  const renderLearningAnalysisCard = (
    result: LearningAnalysisResult,
    keyPrefix: string,
    ai?: AiResultItem,
  ): ReactNode => (
    <div className="overflow-hidden rounded-xl border border-primary/18 bg-primary/[4%]">
      <div className="px-4 py-3">
        <div className="flex items-start gap-3">
          <div className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-md bg-primary/10">
            <svg className="h-3 w-3 text-primary" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M9.813 15.904L9 18.75l-.813-2.846a4.5 4.5 0 00-3.09-3.09L2.25 12l2.846-.813a4.5 4.5 0 003.09-3.09L9 5.25l.813 2.846a4.5 4.5 0 003.09 3.09L15.75 12l-2.846.813a4.5 4.5 0 00-3.09 3.09z" />
            </svg>
          </div>
          <div className="min-w-0 flex-1">
            <p className="mb-1 text-[11px] font-medium text-primary">
              本次学习分析
            </p>
            <p className="text-xs leading-6 text-text">
              {result.summary}
            </p>
          </div>
        </div>
      </div>

      {result.knowledge_points.length > 0 && (
        <div className="border-t border-primary/10 px-4 py-3">
          <p className="mb-2 text-[11px] font-medium text-primary">
            识别出的知识点
          </p>
          <div className="space-y-2">
            {result.knowledge_points.map((point, index) => (
              <div key={`${keyPrefix}-point-${point.name}-${index}`} className="rounded-lg bg-surface/40 px-3 py-2">
                <div className="flex items-center gap-2">
                  <p className="text-xs font-medium text-text">{point.name}</p>
                  <span className="text-[10px] text-text-muted">
                    置信度 {Math.round(point.confidence * 100)}%
                  </span>
                </div>
                <p className="mt-1 text-[11px] leading-5 text-text-muted">
                  {point.example_from_note}
                </p>
              </div>
            ))}
          </div>
        </div>
      )}

      {result.questions_for_user.length > 0 && (
        <div className="border-t border-primary/10 px-4 py-3">
          <p className="mb-2 text-[11px] font-medium text-primary">
            建议继续追问
          </p>
          <ul className="space-y-1">
            {result.questions_for_user.map((question, index) => (
              <li key={`${keyPrefix}-question-${index}`} className="flex items-start gap-2 text-xs leading-5 text-text-muted">
                <span className="mt-[5px] inline-block h-1 w-1 shrink-0 rounded-full bg-primary/50" />
                {question}
              </li>
            ))}
          </ul>
        </div>
      )}

      {result.suggested_memory_updates.length > 0 && (
        <div className="border-t border-primary/10 px-4 py-3">
          <p className="mb-2 text-[11px] font-medium text-primary">
            本次识别的候选知识
          </p>
          <p className="mb-2 text-[11px] leading-5 text-text-muted">
            这些内容会先作为待确认候选项，后续需要通过宠物对话再决定是否进入用户知识记忆。
          </p>
          <div className="space-y-2">
            {result.suggested_memory_updates.map((update, index) => {
              const matchedTopic = knowledgeTopicByName.get(normalizeTopicName(update.topic));
              const candidateTopicId = matchedTopic?.canPromote ? matchedTopic.topicId : null;
              const matchedPoint = result.knowledge_points.find((point) =>
                normalizeTopicName(point.name) === normalizeTopicName(update.topic),
              );
              return (
                <div key={`${keyPrefix}-memory-${update.topic}-${index}`} className="rounded-lg bg-surface/40 px-3 py-2">
                  <div className="flex items-center gap-2">
                    <p className="text-xs font-medium text-text">{update.topic}</p>
                    <span className="text-[10px] text-text-muted">
                      {matchedTopic?.masteryLevel ?? KNOWLEDGE_STATUS_LABELS[update.mastery_level] ?? "待确认"}
                    </span>
                  </div>
                  <p className="mt-1 text-[11px] leading-5 text-text-muted">
                    {update.evidence}
                  </p>
                  {candidateTopicId && (
                    <div className="mt-3">
                      <p className="mb-2 text-[11px] leading-5 text-text-muted">
                        先把这个候选知识交给宠物，聊过之后再决定是否写入知识记忆。
                      </p>
                      <button
                        type="button"
                        onClick={() => handleStartLearningSession(
                          candidateTopicId,
                          update.topic,
                          result.summary,
                          update.evidence,
                          matchedPoint?.example_from_note ?? null,
                          result.questions_for_user,
                        )}
                        className="inline-flex items-center gap-1.5 rounded-full bg-secondary/15 px-3 py-1.5 text-[11px] font-medium text-secondary transition hover:bg-secondary/25"
                      >
                        和宠物聊聊
                      </button>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}

      {ai && (
        <div className="border-t border-primary/10 px-4 py-2">
          <div className="flex items-center gap-3 text-[10px] text-text0">
            {ai.model_name && <span>{ai.model_name}</span>}
            <span className="text-text-muted">·</span>
            <span>
              {ai.trigger_mode === "auto"
                ? "自动分析"
                : ai.trigger_mode === "smart"
                  ? "智能分析"
                  : "手动分析"}
            </span>
            <span className="text-text-muted">·</span>
            <span>{formatDateTime(ai.created_at)}</span>
          </div>
        </div>
      )}
    </div>
  );

  useEffect(() => {
    setLatestAiResult(null);
    setAiError(null);
  }, [record?.id]);

  // Empty state
  if (!record) {
    return (
      <div className="flex h-full items-center justify-center px-6">
        <div className="text-center">
          <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-2xl bg-surface-2/50">
            <svg className="h-6 w-6 text-text0" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M19.5 14.25v-2.625a3.375 3.375 0 00-3.375-3.375h-1.5A1.125 1.125 0 0113.5 7.125v-1.5a3.375 3.375 0 00-3.375-3.375H8.25m0 12.75h7.5m-7.5 3H12M10.5 2.25H5.625c-.621 0-1.125.504-1.125 1.125v17.25c0 .621.504 1.125 1.125 1.125h12.75c.621 0 1.125-.504 1.125-1.125V11.25a9 9 0 00-9-9z" />
            </svg>
          </div>
          <p className="mt-4 text-sm text-text0">选择一条记录查看详情</p>
        </div>
      </div>
    );
  }

  if (loading && !editingContent) {
    return (
      <div className="flex h-full items-center justify-center">
        <div className="h-5 w-5 animate-spin rounded-full border-2 border-secondary/30 border-t-secondary" />
      </div>
    );
  }

  const hasTask = !!record.task;
  const documentSaveStatus = getDocumentSaveStatus({
    titleDraft,
    savedTitle: lastSavedTitleRef.current,
    contentDraft,
    savedContent: lastSavedContentRef.current,
  });

  return (
    <div className="flex h-full flex-col overflow-hidden">
      {!import.meta.env.VITE_NOTES_ONLY && onBackToGraph && record.type !== "task" && (
        <div className="flex shrink-0 items-center justify-between gap-3 border-b border-primary/15 bg-primary/[5%] px-5 py-2">
          <span className="truncate text-[11px] text-text-muted">知识图谱 / {record.title || "当前记录"}</span>
          <button
            type="button"
            onClick={onBackToGraph}
            className="shrink-0 rounded-full bg-primary/15 px-3 py-1 text-xs font-medium text-primary transition hover:bg-primary/25"
          >
            ← {graphReturnLabel}
          </button>
        </div>
      )}
      {/* Header */}
      <div className={`shrink-0 border-b border-border px-5 py-3 ${
        editingContent ? "sticky top-0 z-20 bg-bg/95 backdrop-blur" : ""
      }`}>
        {editingContent && shouldMountRichEditorForRecord(draftRecordId, record.id) ? (
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
            <input
              type="text"
              value={titleDraft}
              onChange={(event) => setTitleDraft(event.target.value)}
              onKeyDown={(event) => {
                if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s") {
                  event.preventDefault();
                  void saveDocument();
                }
              }}
              placeholder="无标题"
              aria-label="文档标题"
              className="min-w-40 flex-1 bg-transparent px-1 py-1 text-base font-medium text-text outline-none placeholder:text-text-muted"
            />
            {record.type === "note" && (
              <NoteHistoryDialog
                key={record.id}
                record={record}
                dirty={isSavingContent || !!saveError ||
                  titleDraft.trim() !== (record.title ?? "").trim() ||
                  contentDraft.trim() !== (record.content ?? "").trim()}
                onRestore={(next) => {
                  editSessionRef.current = writeQueueRef.current.beginSession();
                  pendingContentSaveRef.current = null;
                  pendingTitleSaveRef.current = null;
                  lastSavedContentRef.current = next.content ?? "";
                  lastSavedTitleRef.current = next.title ?? "";
                  setTitleDraft(next.title ?? "");
                  setContentDraft(next.content ?? "");
                  setHistoryEpoch(n => n + 1);
                  hydrateRecord(next);
                }}
              />
            )}
            <span className="whitespace-nowrap text-[11px] text-text-muted">Ctrl+S 立即保存</span>
            {saveError ? (
              <span
                className="ml-auto inline-flex items-center gap-1.5 rounded-full bg-danger/15 px-2.5 py-0.5 text-[11px] font-medium text-danger"
                role="status"
              >
                <svg className="h-3 w-3 shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                  <path strokeLinecap="round" strokeLinejoin="round" d="M12 9v3.75m-9.303 3.376c-.866 1.5.217 3.374 1.948 3.374h14.71c1.73 0 2.813-1.874 1.948-3.374L13.949 3.378c-.866-1.5-3.032-1.5-3.898 0L2.697 16.126zM12 15.75h.007v.008H12v-.008z" />
                </svg>
                {saveError}
              </span>
            ) : isSavingContent ? (
              <span
                className="ml-auto inline-flex items-center gap-1.5 rounded-full bg-amber-400/15 px-2.5 py-0.5 text-[11px] font-medium text-amber-300"
                role="status"
                aria-live="polite"
              >
                <span className="inline-block h-2.5 w-2.5 animate-spin rounded-full border border-amber-300/30 border-t-amber-300" />
                保存中…
              </span>
            ) : documentSaveStatus === "有未保存更改" ? (
              <span
                className="ml-auto inline-flex items-center gap-1.5 rounded-full bg-amber-400/15 px-2.5 py-0.5 text-[11px] font-medium text-amber-300"
                role="status"
                aria-live="polite"
              >
                <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-amber-300" />
                未保存
              </span>
            ) : (
              <span
                className="ml-auto inline-flex items-center gap-1 rounded-full bg-emerald-400/15 px-2.5 py-0.5 text-[11px] font-medium text-emerald-300"
                role="status"
                aria-live="polite"
              >
                <svg className="h-3 w-3 shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}>
                  <path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" />
                </svg>
                已保存
              </span>
            )}
          </div>
        ) : editingContent ? (
          <div className="flex flex-1 items-center justify-center text-sm text-text-muted">
            正在载入笔记…
          </div>
        ) : (
        <div className="flex items-center gap-2">
          {!editingContent && (
            <button
              type="button"
              onClick={startEditContent}
              className="inline-flex items-center gap-1 rounded-full bg-secondary/15 px-2.5 py-1
                text-xs font-medium text-secondary transition hover:bg-secondary/25"
            >
              <svg className="h-3 w-3" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M16.862 4.487l1.687-1.688a1.875 1.875 0 112.652 2.652L10.582 16.07a4.5 4.5 0 01-1.897 1.13L6 18l.8-2.685a4.5 4.5 0 011.13-1.897l8.932-8.931zm0 0L19.5 7.125" />
              </svg>
              编辑
            </button>
          )}

          {!import.meta.env.VITE_NOTES_ONLY && !editingContent && !hasTask && (
            <button
              type="button"
              onClick={() => void handleConvertToTask()}
              disabled={converting}
              className="inline-flex items-center gap-1.5 rounded-full bg-secondary/10 px-3 py-1
                text-xs font-medium text-secondary transition hover:bg-secondary/20
                disabled:opacity-50"
            >
              {converting ? (
                <span className="inline-block h-3 w-3 animate-spin rounded-full border border-secondary/30 border-t-secondary" />
              ) : (
                <svg className="h-3.5 w-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                  <path strokeLinecap="round" strokeLinejoin="round" d="M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2m-6 9l2 2 4-4" />
                </svg>
              )}
              转为待办
            </button>
          )}

          {!import.meta.env.VITE_NOTES_ONLY && growthPreviewEnabled && !editingContent && (
            <button
              type="button"
              onClick={() => void handleTriggerAi()}
              disabled={aiAnalyzing}
              className="inline-flex items-center gap-1.5 rounded-full px-3 py-1
                text-xs font-medium text-violet-300 transition
                hover:bg-violet-400/15 disabled:opacity-50"
            >
              {aiAnalyzing ? (
                <span className="inline-block h-3 w-3 animate-spin rounded-full border border-violet-400/30 border-t-violet-400" />
              ) : (
                <svg className="h-3.5 w-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                  <path strokeLinecap="round" strokeLinejoin="round" d="M9.813 15.904L9 18.75l-.813-2.846a4.5 4.5 0 00-3.09-3.09L2.25 12l2.846-.813a4.5 4.5 0 003.09-3.09L9 5.25l.813 2.846a4.5 4.5 0 003.09 3.09L15.75 12l-2.846.813a4.5 4.5 0 00-3.09 3.09z" />
                </svg>
              )}
              {aiAnalyzing ? "分析中…" : "AI 分析"}
            </button>
          )}

          <div className="flex-1" />

          {!editingContent && (
            <button
              type="button"
              onClick={() => onDelete(record.id)}
              className="inline-flex items-center gap-1 rounded-full px-2.5 py-1
                text-xs text-text0 transition hover:bg-danger/10 hover:text-danger"
            >
              <svg className="h-3.5 w-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" />
              </svg>
              删除
            </button>
          )}
        </div>
        )}
      </div>

      {/* Tags strip — hidden for task-type records while editing (matches the floating bar, which has no tag strip) */}
      {!(record.type === "task" && editingContent) && (
      <div className="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-border px-5 py-2">
        <span className="mr-1 text-[10px] font-medium uppercase tracking-[0.2em] text-text0">标签</span>
        {record.tags && record.tags.length > 0
          ? record.tags.map((tag) => {
              const hasColor = !!tag.color;
              return (
                <span
                  key={tag.id}
                  className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] ${hasColor ? "" : "bg-white/5 text-text"}`}
                  style={hasColor ? { backgroundColor: `${tag.color!}1a`, color: tag.color! } : undefined}
                >
                  {tag.name}
                  <button
                    type="button"
                    onClick={() => void handleRemoveTag(tag.id)}
                    className="ml-0.5 rounded-full p-0.5 opacity-60 transition hover:opacity-100"
                  >
                    <svg className="h-2.5 w-2.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                      <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
                    </svg>
                  </button>
                </span>
              );
            })
          : null}
        {/* Add tag button */}
        <div className="relative">
          <button
            type="button"
            onClick={() => setShowTagPopover((prev) => !prev)}
            className="inline-flex items-center gap-0.5 rounded-full border border-dashed border-white/15 px-2 py-0.5 text-[11px] text-text-muted transition hover:border-white/30 hover:text-text"
          >
            <svg className="h-3 w-3" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M12 4.5v15m7.5-7.5h-15" />
            </svg>
            添加
          </button>
          {showTagPopover && (
            <div
              ref={tagPopoverRef}
              className="absolute left-0 z-50 mt-1 w-56 rounded-xl border border-border bg-surface/95 p-3 shadow-2xl backdrop-blur-xl"
            >
              {availableTags.length > 0 ? (
                <div className="mb-2">
                  <p className="mb-1.5 text-[10px] font-medium text-text-muted">已有标签</p>
                  <div className="flex flex-wrap gap-1">
                    {availableTags.map((tag) => {
                      const hasColor = !!tag.color;
                      return (
                        <button
                          key={tag.id}
                          type="button"
                          onClick={() => void handleAddTag(tag.id)}
                          className={`rounded-full px-2 py-0.5 text-[10px] font-medium transition ${hasColor ? "" : "bg-white/5 text-text-muted hover:bg-white/10 hover:text-text"}`}
                          style={hasColor ? { backgroundColor: `${tag.color!}1a`, color: tag.color! } : undefined}
                        >
                          {tag.name}
                        </button>
                      );
                    })}
                  </div>
                </div>
              ) : (
                <p className="text-[11px] text-text-muted">暂无可添加标签</p>
              )}
            </div>
          )}
        </div>
      </div>
      )}

      {/* Body + TOC rail */}
      <div className="flex min-h-0 flex-1">
        {editingContent ? (
          <div className="flex min-w-0 flex-1 flex-col">
            {record.type === "task" && record.task && (
              <div className="mx-5 mt-4 shrink-0 space-y-4 rounded-xl border border-border bg-surface/60 p-4 backdrop-blur">
                {/* 任务重要性 */}
                <section>
                  <p className="mb-2 text-[10px] font-medium uppercase tracking-[0.2em] text-text0">
                    任务重要性
                  </p>
                  <div className="flex flex-wrap gap-1.5">
                    {TASK_PRIORITY_OPTIONS.map((opt) => {
                      const isActive = record.task!.priority === opt.value;
                      return (
                        <button
                          key={opt.value}
                          type="button"
                          onClick={() => void handleUpdatePriority(opt.value)}
                          disabled={updatingStatus || isActive}
                          className={`
                            inline-flex items-center gap-1.5 rounded-full px-3 py-1.5
                            text-xs font-medium transition-all duration-150
                            ${
                              isActive
                                ? opt.activeClasses
                                : "bg-white/5 text-text-muted hover:bg-white/10 hover:text-text"
                            }
                            disabled:cursor-not-allowed disabled:opacity-60
                          `}
                        >
                          <span
                            className={`inline-block h-1.5 w-1.5 rounded-full ${isActive ? opt.dot : `${opt.dot} opacity-40`}`}
                          />
                          {opt.label}
                          {updatingStatus && isActive && (
                            <span className="inline-block h-2.5 w-2.5 animate-spin rounded-full border border-current border-t-transparent" />
                          )}
                        </button>
                      );
                    })}
                  </div>
                </section>

                {/* 截止日期 */}
                <section>
                  <p className="mb-2 text-[10px] font-medium uppercase tracking-[0.2em] text-text0">
                    截止日期
                  </p>
                  <div>
                    <button
                      type="button"
                      onClick={() => setShowDatePicker((v) => !v)}
                      className="flex w-full items-center gap-2 rounded-lg border border-border
                        bg-surface/80 px-3 py-2 text-sm transition
                        hover:border-white/20"
                    >
                      <svg
                        className="h-4 w-4 shrink-0 text-text0"
                        fill="none"
                        viewBox="0 0 24 24"
                        stroke="currentColor"
                        strokeWidth={1.5}
                      >
                        <path
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          d="M6.75 3v2.25M17.25 3v2.25M3 18.75V7.5a2.25 2.25 0 012.25-2.25h13.5A2.25
                            2.25 0 0121 7.5v11.25m-18 0A2.25 2.25 0 005.25 21h13.5A2.25 2.25 0 0021
                            18.75m-18 0v-7.5A2.25 2.25 0 015.25 9h13.5A2.25 2.25 0 0121 11.25v7.5"
                        />
                      </svg>

                      {(() => {
                        const dueInfo = getDueDisplay(record.task!.due_at);
                        return dueInfo ? (
                          <span className={dueInfo.className}>{dueInfo.display}</span>
                        ) : (
                          <span className="italic text-text0">未设置</span>
                        );
                      })()}

                      <div className="flex-1" />

                      <svg
                        className={`h-3.5 w-3.5 text-text0 transition-transform duration-200 ${
                          showDatePicker ? "rotate-180" : ""
                        }`}
                        fill="none"
                        viewBox="0 0 24 24"
                        stroke="currentColor"
                        strokeWidth={2}
                      >
                        <path strokeLinecap="round" strokeLinejoin="round" d="M19.5 8.25l-7.5 7.5-7.5-7.5" />
                      </svg>
                    </button>

                    {showDatePicker && (
                      <div className="mt-2">
                        <DatePicker
                          value={record.task!.due_at ? (() => {
                            const d = new Date(record.task!.due_at);
                            return isNaN(d.getTime()) ? null : d;
                          })() : null}
                          onChange={(date) => {
                            const y = date.getFullYear();
                            const m = String(date.getMonth() + 1).padStart(2, "0");
                            const day = String(date.getDate()).padStart(2, "0");
                            const dateStr = `${y}-${m}-${day}`;
                            void handleUpdateDueAt(dateStr);
                            setShowDatePicker(false);
                          }}
                          onClear={() => {
                            void handleUpdateDueAt(null);
                            setShowDatePicker(false);
                          }}
                        />
                      </div>
                    )}
                  </div>
                </section>

                {/* 重复 */}
                <section>
                  <p className="mb-2 text-[10px] font-medium uppercase tracking-[0.2em] text-text0">
                    重复
                  </p>
                  <div>
                    <button
                      type="button"
                      onClick={() => setShowRepeatPicker((v) => !v)}
                      className="flex w-full items-center gap-2 rounded-lg border border-border
                        bg-surface/80 px-3 py-2 text-sm transition
                        hover:border-white/20"
                    >
                      <svg
                        className="h-4 w-4 shrink-0 text-text0"
                        fill="none"
                        viewBox="0 0 24 24"
                        stroke="currentColor"
                        strokeWidth={1.5}
                      >
                        <path
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          d="M16.023 9.348h4.992v-.001M2.985 19.644v-4.992m0 0h4.992m-4.993 0l3.181 3.183a8.25 8.25 0 0013.803-3.7M4.031 9.865a8.25 8.25 0 0113.803-3.7l3.181 3.182"
                        />
                      </svg>

                      {(() => {
                        const rule = parseRepeatRule(record.task!.repeat_rule);
                        return rule ? (
                          <span className="text-secondary">{formatRepeatRule(rule)}</span>
                        ) : (
                          <span className="italic text-text0">不重复</span>
                        );
                      })()}

                      <div className="flex-1" />

                      <svg
                        className={`h-3.5 w-3.5 text-text0 transition-transform duration-200 ${
                          showRepeatPicker ? "rotate-180" : ""
                        }`}
                        fill="none"
                        viewBox="0 0 24 24"
                        stroke="currentColor"
                        strokeWidth={2}
                      >
                        <path strokeLinecap="round" strokeLinejoin="round" d="M19.5 8.25l-7.5 7.5-7.5-7.5" />
                      </svg>
                    </button>

                    {showRepeatPicker && (
                      <div className="mt-2 space-y-1 rounded-lg border border-border bg-surface/80 p-2">
                        <RepeatOption
                          label="不重复"
                          active={!record.task!.repeat_rule}
                          onClick={async () => {
                            await handleUpdateRepeatRule(null);
                            setShowRepeatPicker(false);
                          }}
                        />
                        <RepeatOption
                          label="每天"
                          active={record.task!.repeat_rule?.startsWith('{"type":"daily"}') ?? false}
                          onClick={async () => {
                            await handleUpdateRepeatRule('{"type":"daily"}');
                            setShowRepeatPicker(false);
                          }}
                        />
                        <RepeatOption
                          label="工作日"
                          active={record.task!.repeat_rule?.startsWith('{"type":"weekdays"}') ?? false}
                          onClick={async () => {
                            await handleUpdateRepeatRule('{"type":"weekdays"}');
                            setShowRepeatPicker(false);
                          }}
                        />
                        <WeeklyRepeatOption
                          currentRule={parseRepeatRule(record.task!.repeat_rule)}
                          onSelect={async (days: number[]) => {
                            const rule: RepeatRule = { type: "weekly", days };
                            await handleUpdateRepeatRule(JSON.stringify(rule));
                          }}
                          onClose={() => setShowRepeatPicker(false)}
                        />
                      </div>
                    )}
                  </div>
                </section>
              </div>
            )}
            {record.type === "task" ? (
              <>
                {/* 内容 (plain text) */}
                <section className="mx-5 mt-4 flex min-h-0 flex-1 flex-col">
                  <p className="mb-2 text-[10px] font-medium uppercase tracking-[0.2em] text-text0">
                    内容
                  </p>
                  <textarea
                    value={contentDraft}
                    onChange={(e) => setContentDraft(e.target.value)}
                    placeholder="添加内容…"
                    className="w-full min-h-0 flex-1 resize-none rounded-xl border border-border
                      bg-surface/80 px-3 py-2 text-sm leading-6 text-text
                      outline-none transition focus:border-secondary/40
                      focus:ring-2 focus:ring-secondary/20"
                  />
                </section>

                {/* 附件 */}
                <section className="mx-5 mt-4 shrink-0">
                  <p className="mb-2 text-[10px] font-medium uppercase tracking-[0.2em] text-text0">
                    附件
                  </p>
                  {record.attachments.length === 0 ? (
                    <p className="text-xs italic text-text0">暂无附件</p>
                  ) : (
                    <div className="flex flex-wrap gap-2">
                      {record.attachments
                        .filter((a) => a.file_type === "image" || a.file_type === "screenshot")
                        .map((att) => (
                          <img
                            key={att.id}
                            src={convertFileSrc(att.local_path)}
                            alt=""
                            className="h-16 w-16 rounded-lg border border-border object-cover"
                          />
                        ))}
                      {record.attachments
                        .filter((a) => a.file_type !== "image" && a.file_type !== "screenshot")
                        .map((att) => (
                          <span
                            key={att.id}
                            className="inline-flex items-center gap-1.5 rounded-full border border-white/8 bg-surface/50 px-2.5 py-1 text-[11px] text-text-muted"
                          >
                            <svg className="h-3 w-3 text-text0" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5}>
                              <path strokeLinecap="round" strokeLinejoin="round" d="M7 21h10a2 2 0 002-2V9.414a1 1 0 00-.293-.707l-5.414-5.414A1 1 0 0012.586 3H7a2 2 0 00-2 2v14a2 2 0 002 2z" />
                            </svg>
                            {att.local_path.split(/[\\/]/).pop()}
                          </span>
                        ))}
                    </div>
                  )}
                </section>
              </>
            ) : (
              /* ── Edit view: WYSIWYG (BlockNote) rich-text editor ── */
              <MarkdownEditor
                key={record.id + ":" + historyEpoch}
                markdown={contentDraft}
                onChange={setContentDraft}
                onSave={(latestMarkdown) => saveContent(latestMarkdown)}
                onImagePreview={openPreview}
                onFlushReady={(flush) => {
                  flushRichEditorRef.current = flush;
                  richEditorRecordIdRef.current = flush ? record.id : null;
                }}
                onContainerReady={(element) => {
                  markdownContainerRef.current = element;
                }}
                onAddImagePaths={registerImagePaths}
                onAddImageFile={registerImageBlob}
                className="document-editor min-w-0 flex-1"
              />
            )}
          </div>
        ) : (
          /* ── View mode: scrollable body ── */
          <div className="flex-1 overflow-y-auto overscroll-contain">
            <div className="space-y-5 p-5">
              {/* Title */}
              <section>
                {editingTitle ? (
                  <input
                    ref={titleRef}
                    type="text"
                    value={titleDraft}
                    onChange={(e) => setTitleDraft(e.target.value)}
                    onBlur={() => void saveTitle()}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        void saveTitle();
                      }
                      if (e.key === "Escape") {
                        setEditingTitle(false);
                      }
                    }}
                    placeholder="添加标题…"
                    className="w-full rounded-xl border border-border bg-surface/80 px-3 py-2
                      text-base font-medium text-text outline-none transition
                      focus:border-secondary/40 focus:ring-2 focus:ring-secondary/20"
                  />
                ) : (
                  <div className="group flex items-start gap-2">
                    <h2 className="flex-1 text-lg font-medium leading-7 text-text select-text">
                      {record.title || (
                        <span className="italic text-text0">无标题</span>
                      )}
                    </h2>
                    <button
                      type="button"
                      onClick={startEditTitle}
                      title="编辑标题"
                      className="mt-1 shrink-0 rounded-lg p-1 text-text-muted opacity-0 transition hover:bg-white/5 hover:text-text focus:opacity-100 group-hover:opacity-100"
                    >
                      <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.8}>
                        <path strokeLinecap="round" strokeLinejoin="round" d="M16.862 4.487l1.687-1.688a1.875 1.875 0 112.652 2.652L10.582 16.07a4.5 4.5 0 01-1.897 1.13L6 18l.8-2.685a4.5 4.5 0 011.13-1.897l8.932-8.931zm0 0L19.5 7.125" />
                      </svg>
                    </button>
                  </div>
                )}
              </section>

              {/* Meta badges */}
              <div className="flex flex-wrap gap-2">
                <span className="inline-flex items-center gap-1 rounded-full bg-white/5 px-2.5 py-1 text-[11px] text-text">
                  <span className={`inline-block h-1.5 w-1.5 rounded-full ${
                    record.type === "note" ? "bg-text-muted" : "bg-secondary"
                  }`} />
                  {TYPE_LABELS[record.type] ?? record.type}
                </span>
                <span className="inline-flex items-center gap-1 rounded-full bg-white/5 px-2.5 py-1 text-[11px] text-text">
                  {STATUS_LABELS[record.status] ?? record.status}
                </span>
                <span className="rounded-full bg-white/5 px-2.5 py-1 text-[11px] text-text-muted">
                  {SOURCE_LABELS[record.source] ?? record.source}
                </span>
              </div>

              {/* Content */}
              <section>
                <p className="mb-1.5 text-[10px] font-medium uppercase tracking-[0.2em] text-text0">
                  内容
                </p>
                {record.content ? (
                  <div className="markdown-body select-text" ref={markdownContainerRef}>
                    <ReactMarkdown remarkPlugins={[remarkGfm]} components={mdComponents} urlTransform={markdownUrlTransform}>
                      {record.content}
                    </ReactMarkdown>
                  </div>
                ) : (
                  <button
                    type="button"
                    onClick={startEditContent}
                    className="group w-full text-left"
                  >
                    <p className="text-sm italic leading-6 text-text0">
                      无内容，点击添加
                    </p>
                  </button>
                )}
              </section>

              {/* ── Task section ── */}
              {hasTask && record.task && (
                <section>
                  <p className="mb-2 text-[10px] font-medium uppercase tracking-[0.2em] text-text0">
                    待办信息
                  </p>
                  <div className="rounded-2xl border border-secondary/15 bg-secondary/5 p-4">
                    {/* Interactive status update buttons */}
                    <div className="mb-3">
                      <p className="mb-2 text-[10px] font-medium text-text-muted">
                        更新重要性
                      </p>
                      <div className="flex flex-wrap gap-1.5">
                        {TASK_PRIORITY_OPTIONS.map((opt) => {
                          const isActive = record.task!.priority === opt.value;
                          return (
                            <button
                              key={opt.value}
                              type="button"
                              onClick={() => void handleUpdatePriority(opt.value)}
                              disabled={updatingStatus || isActive}
                              className={`
                                inline-flex items-center gap-1.5 rounded-full px-3 py-1.5
                                text-xs font-medium transition-all duration-150
                                ${
                                  isActive
                                    ? opt.activeClasses
                                    : "bg-white/5 text-text-muted hover:bg-white/10 hover:text-text"
                                }
                                disabled:opacity-60 disabled:cursor-not-allowed
                              `}
                            >
                              {!isActive && (
                                <span className={`inline-block h-1.5 w-1.5 rounded-full ${opt.dot} opacity-40`} />
                              )}
                              {isActive && (
                                <span className={`inline-block h-1.5 w-1.5 rounded-full ${opt.dot}`} />
                              )}
                              {opt.label}
                              {updatingStatus && isActive && (
                                <span className="inline-block h-2.5 w-2.5 animate-spin rounded-full border border-current border-t-transparent" />
                              )}
                            </button>
                          );
                        })}
                      </div>
                    </div>

                    {/* Task metadata */}
                    <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 border-t border-secondary/10 pt-3">
                      {record.task.task_status !== "done" && (
                        <button
                          type="button"
                          onClick={() => void handleUpdateStatus("done")}
                          disabled={updatingStatus}
                          className="rounded-full bg-secondary/15 px-2.5 py-1 text-[11px] text-secondary hover:bg-secondary/25 disabled:opacity-60"
                        >
                          标记已完成
                        </button>
                      )}
                      <span className="text-[11px] text-text-muted">
                        重要性：
                        {record.task.priority === "high"
                          ? "P0"
                          : record.task.priority === "low"
                            ? "P2"
                            : "P1"}
                      </span>
                      {record.task.due_at && (
                        <span className="rounded-full bg-danger/10 px-2 py-0.5 text-[10px] text-danger">
                          截止：{formatDateTime(record.task.due_at)}
                        </span>
                      )}
                      {record.task.completed_at && (
                        <span className="rounded-full bg-secondary/10 px-2 py-0.5 text-[10px] text-secondary">
                          完成于 {formatDateTime(record.task.completed_at)}
                        </span>
                      )}
                    </div>
                  </div>
                </section>
              )}

              {/* 非图片附件 */}
              {record.attachments
                .filter((a) => a.file_type !== "image" && a.file_type !== "screenshot")
                .length > 0 && (
                  <section>
                    <p className="mb-2 text-[10px] font-medium uppercase tracking-[0.2em] text-text0">
                      附件
                    </p>
                    <div className="flex flex-wrap gap-2">
                      {record.attachments
                        .filter((a) => a.file_type !== "image" && a.file_type !== "screenshot")
                        .map((att) => (
                          <span
                            key={att.id}
                            className="inline-flex items-center gap-1.5 rounded-full border border-white/8 bg-surface/50 px-2.5 py-1 text-[11px] text-text-muted"
                          >
                            <svg className="h-3 w-3 text-text0" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5}>
                              <path strokeLinecap="round" strokeLinejoin="round" d="M7 21h10a2 2 0 002-2V9.414a1 1 0 00-.293-.707l-5.414-5.414A1 1 0 0012.586 3H7a2 2 0 00-2 2v14a2 2 0 002 2z" />
                            </svg>
                            {att.local_path.split(/[\\/]/).pop()}
                          </span>
                        ))}
                    </div>
                  </section>
              )}

              {/* AI Results */}
              {!import.meta.env.VITE_NOTES_ONLY && growthPreviewEnabled && (visibleLatestAiResult || persistedLearningAnalysisEntries.length > 0 || legacyAiResults.length > 0) && (
                <section ref={aiSectionRef}>
                  <p className="mb-2 text-[10px] font-medium uppercase tracking-[0.2em] text-text0">
                    AI 分析
                  </p>
                  <div className="space-y-3">
                    {visibleLatestAiResult && (
                      <>{renderLearningAnalysisCard(visibleLatestAiResult, "latest")}</>
                    )}

                    {persistedLearningAnalysisEntries.map(({ ai, result }) => (
                      <div key={ai.id}>
                        {renderLearningAnalysisCard(result, ai.id, ai)}
                      </div>
                    ))}

                    {legacyAiResults.map((ai) => (
                      <div
                        key={ai.id}
                        className="overflow-hidden rounded-xl border border-violet-400/12 bg-violet-400/[3%]"
                      >
                        {/* Summary */}
                        {ai.summary && (
                          <div className="px-4 py-3">
                            <div className="flex items-start gap-3">
                              <div className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-md bg-violet-400/10">
                                <svg className="h-3 w-3 text-violet-400" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                                  <path strokeLinecap="round" strokeLinejoin="round" d="M3.75 6.75h16.5M3.75 12h16.5m-16.5 5.25H12" />
                                </svg>
                              </div>
                              <div className="min-w-0 flex-1">
                                <p className="text-[11px] font-medium text-violet-300 mb-1">
                                  智能摘要
                                </p>
                                <p className="text-xs leading-6 text-text">
                                  {ai.summary}
                                </p>
                              </div>
                            </div>
                          </div>
                        )}

                        {/* Suggested tasks */}
                        {ai.suggested_tasks && (
                          <div className="border-t border-violet-400/8 px-4 py-3">
                            <div className="flex items-start gap-3">
                              <div className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-md bg-primary/10">
                                <svg className="h-3 w-3 text-primary" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                                  <path strokeLinecap="round" strokeLinejoin="round" d="M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2" />
                                </svg>
                              </div>
                              <div className="min-w-0 flex-1">
                                <p className="text-[11px] font-medium text-primary mb-1">
                                  建议待办
                                </p>
                                <ul className="space-y-1">
                                  {ai.suggested_tasks.split("\n").filter(Boolean).map((task, i) => (
                                    <li key={i} className="flex items-start gap-2 text-xs leading-5 text-text-muted">
                                      <span className="mt-[5px] inline-block h-1 w-1 shrink-0 rounded-full bg-primary/40" />
                                      {task}
                                    </li>
                                  ))}
                                </ul>
                              </div>
                            </div>
                          </div>
                        )}

                        {/* Tags */}
                        {ai.tags && (
                          <div className="border-t border-violet-400/8 px-4 py-2.5">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <svg className="h-3 w-3 text-violet-400/60" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                                <path strokeLinecap="round" strokeLinejoin="round" d="M9.568 3H5.25A2.25 2.25 0 003 5.25v4.318c0 .597.237 1.17.659 1.591l9.581 9.581c.699.699 1.78.872 2.607.33a18.095 18.095 0 005.223-5.223c.542-.827.369-1.908-.33-2.607L11.16 3.66A2.25 2.25 0 009.568 3z" />
                                <path strokeLinecap="round" strokeLinejoin="round" d="M6 6h.008v.008H6V6z" />
                              </svg>
                              {ai.tags.split(",").map((tag, i) => (
                                <span
                                  key={i}
                                  className="rounded-full bg-violet-400/8 px-2 py-0.5 text-[10px] text-violet-300/80"
                                >
                                  {tag.trim()}
                                </span>
                              ))}
                            </div>
                          </div>
                        )}

                        {/* Model & trigger meta */}
                        <div className="border-t border-violet-400/8 px-4 py-2">
                          <div className="flex items-center gap-3 text-[10px] text-text0">
                            {ai.model_name && (
                              <span>{ai.model_name}</span>
                            )}
                            <span className="text-text-muted">·</span>
                            <span>
                              {ai.trigger_mode === "auto"
                                ? "自动分析"
                                : ai.trigger_mode === "smart"
                                  ? "智能分析"
                                  : "手动分析"}
                            </span>
                            <span className="text-text-muted">·</span>
                            <span>
                              {(() => {
                                try {
                                  return new Date(ai.created_at).toLocaleString("zh-CN", {
                                    month: "2-digit",
                                    day: "2-digit",
                                    hour: "2-digit",
                                    minute: "2-digit",
                                  });
                                } catch {
                                  return ai.created_at;
                                }
                              })()}
                            </span>
                          </div>
                        </div>
                      </div>
                    ))}
                  </div>
                </section>
              )}

              {!import.meta.env.VITE_NOTES_ONLY && growthPreviewEnabled && effectiveKnowledgeTopics.length > 0 && (
                <section>
                  <p className="mb-2 text-[10px] font-medium uppercase tracking-[0.2em] text-text0">
                    待确认知识状态
                  </p>
                  <p className="mb-3 text-[11px] leading-5 text-text-muted">
                    这里展示的是从当前记录中沉淀出的候选知识或阶段性状态，不等同于已经确认的用户知识记忆。
                  </p>
                  <div className="space-y-3">
                    {effectiveKnowledgeTopics.map((topic) => (
                      <div
                        key={topic.key}
                        className="overflow-hidden rounded-xl border border-secondary/15 bg-secondary/[4%]"
                      >
                        <div className="px-4 py-3">
                          <div className="flex items-start gap-3">
                            <div className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-md bg-secondary/12">
                              <svg className="h-3 w-3 text-secondary" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                                <path strokeLinecap="round" strokeLinejoin="round" d="M12 6v6l4 2m4-2a8 8 0 11-16 0 8 8 0 0116 0z" />
                              </svg>
                            </div>
                            <div className="min-w-0 flex-1">
                              <div className="flex items-center gap-2">
                                <p className="text-xs font-medium text-secondary">
                                  {topic.name}
                                </p>
                                <span className="text-[10px] text-text-muted">
                                  {topic.masteryLevel}
                                </span>
                              </div>
                              <p className="mt-1 text-xs leading-6 text-text">
                                {topic.summary}
                              </p>
                              <p className="mt-2 text-[11px] leading-5 text-text-muted">
                                证据：{topic.evidenceText}
                              </p>
                            </div>
                          </div>
                        </div>
                      </div>
                    ))}
                  </div>
                </section>
              )}
              {/* AI Error */}
              {!import.meta.env.VITE_NOTES_ONLY && growthPreviewEnabled && aiError && (
                <section>
                  <div className="flex items-start gap-2.5 rounded-xl border border-danger/15 bg-danger/5 px-4 py-3">
                    <svg className="mt-0.5 h-4 w-4 shrink-0 text-danger" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                      <path strokeLinecap="round" strokeLinejoin="round" d="M12 9v3.75m9-.75a9 9 0 11-18 0 9 9 0 0118 0zm-9 3.75h.008v.008H12v-.008z" />
                    </svg>
                    <div>
                      <p className="text-xs font-medium text-danger mb-0.5">
                        AI 分析失败
                      </p>
                      <p className="text-[11px] leading-5 text-danger/70">
                        {aiError}
                      </p>
                    </div>
                  </div>
                </section>
              )}
            </div>
          </div>
        )}

        {/* ── TOC resize handle ── */}
        {toc.length > 0 && (
          <div
            className="col-resize-handle shrink-0"
            onPointerDown={startTocResize}
            onDoubleClick={resetTocWidth}
            role="separator"
            aria-orientation="vertical"
            aria-label="调整目录宽度"
          />
        )}

        {/* ── TOC right rail ── */}
        {toc.length > 0 && (
          <aside
            className="shrink-0 overflow-y-auto border-l border-border bg-bg/30 px-3 py-4"
            style={{ width: tocWidth }}
          >
            <p className="mb-2 text-[10px] font-medium uppercase tracking-[0.2em] text-text0">
              目录
            </p>
            <nav className="space-y-0.5">
              {toc.map((entry, i) => (
                <button
                  key={i}
                  type="button"
                  onClick={() => scrollToHeading(entry.index)}
                  title={entry.text}
                  style={{ paddingLeft: `${getTocEntryIndent(entry.level, tocMinimumLevel)}px` }}
                  className="block w-full truncate text-left text-xs leading-5 text-text-muted transition hover:text-secondary"
                >
                  {entry.text}
                </button>
              ))}
            </nav>
          </aside>
        )}
      </div>

      {/* 全屏图片预览 */}
      {previewSrc && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 backdrop-blur-sm"
          onClick={() => setPreviewSrc(null)}
          onWheel={(event) => {
            event.preventDefault();
            setPreviewZoom((zoom) => clampPreviewZoom(zoom + (event.deltaY < 0 ? PREVIEW_ZOOM_STEP : -PREVIEW_ZOOM_STEP)));
          }}
        >
          <div className="absolute left-4 top-4 z-10 flex items-center gap-1 rounded-full bg-white/10 p-1 text-white">
            <button
              type="button"
              aria-label="缩小图片"
              className="rounded-full px-3 py-1 text-lg leading-none transition hover:bg-white/20 disabled:opacity-40"
              onClick={(event) => {
                event.stopPropagation();
                setPreviewZoom((zoom) => clampPreviewZoom(zoom - PREVIEW_ZOOM_STEP));
              }}
              disabled={previewZoom <= MIN_PREVIEW_ZOOM}
            >
              −
            </button>
            <button
              type="button"
              aria-label="重置图片大小"
              className="min-w-14 rounded-full px-2 py-1 text-xs transition hover:bg-white/20"
              onClick={(event) => {
                event.stopPropagation();
                setPreviewZoom(1);
                setPreviewOffset({ x: 0, y: 0 });
              }}
            >
              {Math.round(previewZoom * 100)}%
            </button>
            <button
              type="button"
              aria-label="放大图片"
              className="rounded-full px-3 py-1 text-lg leading-none transition hover:bg-white/20 disabled:opacity-40"
              onClick={(event) => {
                event.stopPropagation();
                setPreviewZoom((zoom) => clampPreviewZoom(zoom + PREVIEW_ZOOM_STEP));
              }}
              disabled={previewZoom >= MAX_PREVIEW_ZOOM}
            >
              +
            </button>
          </div>
          <button
            type="button"
            className="absolute right-4 top-4 z-10 rounded-full bg-white/10 p-2 text-white transition hover:bg-white/20"
            onClick={() => setPreviewSrc(null)}
          >
            <svg className="h-5 w-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
            </svg>
          </button>
          <img
            src={previewSrc}
            alt="preview"
            onClick={(event) => event.stopPropagation()}
            onPointerDown={(event) => {
              event.stopPropagation();
              event.preventDefault();
              event.currentTarget.setPointerCapture(event.pointerId);
              setIsPreviewDragging(true);
              previewDragRef.current = {
                pointerId: event.pointerId,
                startX: event.clientX,
                startY: event.clientY,
                startOffset: previewOffset,
              };
            }}
            onPointerMove={(event) => {
              const drag = previewDragRef.current;
              if (!drag || drag.pointerId !== event.pointerId) return;
              setPreviewOffset(updatePreviewOffset(drag.startOffset, {
                x: event.clientX - drag.startX,
                y: event.clientY - drag.startY,
              }));
            }}
            onPointerUp={(event) => {
              if (previewDragRef.current?.pointerId === event.pointerId) {
                previewDragRef.current = null;
                setIsPreviewDragging(false);
                event.currentTarget.releasePointerCapture(event.pointerId);
              }
            }}
            onPointerCancel={() => {
              previewDragRef.current = null;
              setIsPreviewDragging(false);
            }}
            style={{ transform: `translate(${previewOffset.x}px, ${previewOffset.y}px) scale(${previewZoom})` }}
            className={`max-h-[90vh] max-w-[90vw] rounded-xl object-contain ${isPreviewDragging ? "" : "transition-transform duration-150"} ${previewZoom > 1 ? "cursor-grab active:cursor-grabbing" : "cursor-default"}`}
          />
        </div>
      )}
    </div>
  );
}
