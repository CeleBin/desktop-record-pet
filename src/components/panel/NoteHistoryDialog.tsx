import { useRef, useState } from "react";
import { createPortal } from "react-dom";
import { changeHistory, listHistory, type Revision } from "../../lib/noteHistory";
import type { RecordWithRelations } from "../../types";
import "./noteHistory.css";

type Text = Pick<Revision, "title" | "content">;

function Preview({ note, label }: { note: Text; label: string }) {
  return <article>
    <small>{label}</small>
    <h3>{note.title || "无标题"}</h3>
    <pre>{note.content || "（空正文）"}</pre>
  </article>;
}

export function NoteHistoryDialog({ record, dirty, onRestore }: {
  record: RecordWithRelations;
  dirty: boolean;
  onRestore: (next: RecordWithRelations) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const generation = useRef(0);
  const [rows, setRows] = useState<Revision[]>([]);
  const [selected, select] = useState<Revision | null>(null);
  const [expanded, setExpanded] = useState(false);
  // Keep all snapshots and protected revisions. Only fold older ungrouped edits.
  let anchor = Infinity;
  const compact = rows.filter(row => {
    const time = Date.parse(row.saved_at);
    if (row.reason !== "edit" && row.reason != null) {
      anchor = Infinity;
      return true;
    }
    if (anchor >= time && anchor - time < 300_000) return false;
    anchor = time;
    return true;
  });
  const [compare, setCompare] = useState(false);
  const [more, setMore] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [original, setOriginal] = useState(record);
  const stale = dirty || original.updated_at !== record.updated_at;

  async function load(before: number | null = null) {
    const ticket = ++generation.current;
    setBusy(true);
    setMessage("正在读取…");
    try {
      const page = await listHistory(record.id, before);
      if (ticket !== generation.current) return;
      setRows(prev => before === null ? page : [...prev, ...page]);
      setMore(page.length === 20);
      setMessage(!before && !page.length ? "暂无历史，可以先保存快照。" : "恢复只修改标题和正文。");
    } catch (error) {
      if (ticket === generation.current) setMessage(String(error));
    } finally {
      if (ticket === generation.current) setBusy(false);
    }
  }

  function open() {
    setExpanded(false);
    setOriginal(record);
    select(null);
    setCompare(false);
    setMore(false);
    setRows([]);
    dialog.current?.showModal();
    void load();
  }

  async function change(version: number | null) {
    if (busy || stale) return;
    if (version !== null && !window.confirm("确认恢复此版本？当前标题和正文会自动保留在历史中。")) return;
    setBusy(true);
    try {
      const next = await changeHistory(original, version);
      if (version !== null) {
        onRestore(next);
        dialog.current?.close();
      } else {
        select(null);
        setCompare(false);
        await load();
      }
    } catch (error) {
      setMessage(String(error));
    } finally {
      setBusy(false);
    }
  }

  return <>
    <button type="button" onClick={open} className="rounded-full border border-border px-3 py-1 text-xs text-text-muted hover:text-text">
      历史版本
    </button>
    {createPortal(<dialog ref={dialog} className="note-history" aria-label="历史版本"
      onCancel={e => { if (busy) e.preventDefault(); }}
      onClose={() => { generation.current++; setRows([]); select(null); }}>
      <header>
        <strong>历史版本</strong>
        <button disabled={busy || stale} onClick={() => void change(null)}>保存快照</button>
        <button disabled={busy} onClick={() => dialog.current?.close()}>关闭</button>
      </header>
      <section>
        <nav aria-label="版本列表">
          <button aria-pressed={!selected} onClick={() => { select(null); setCompare(false); }}>当前版本</button>
          {compact.length < rows.length && (
            <button onClick={() => { setExpanded(!expanded); select(null); setCompare(false); }}>
              {expanded ? "折叠密集记录" : "展开另外 " + (rows.length - compact.length) + " 条记录"}
            </button>
          )}
          {(expanded ? rows : compact).map(row => <button key={row.version} aria-pressed={row.version === selected?.version}
            onClick={() => select(row)}>
            v{row.version} {row.reason === "manual" ? "· 手动快照" : ""}
            <small>{new Date(row.saved_at).toLocaleString("zh-CN")}</small>
          </button>)}
          {more && <button disabled={busy} onClick={() => void load(rows[rows.length - 1].version)}>加载更早版本</button>}
        </nav>
        <div className="history-pages" key={selected?.version ?? "now"}>
          <Preview note={selected ?? original} label={selected ? "历史版本 · v" + selected.version : "当前版本"} />
          {compare && selected && <Preview note={original} label="当前版本" />}
        </div>
      </section>
      <footer>
        <small role="status">{dirty ? "请关闭弹窗并按 Ctrl+S 保存后再操作。" : stale ? "笔记已变化，请重新打开历史版本。" : message}</small>
        {selected && <>
          <button onClick={() => setCompare(!compare)}>{compare ? "单页预览" : "对比当前"}</button>
          <button disabled={busy || stale || (selected.title === original.title && selected.content === original.content)}
            onClick={() => void change(selected.version)}>恢复此版本</button>
        </>}
      </footer>
    </dialog>, document.body)}
  </>;
}
