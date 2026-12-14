import { invoke } from "@tauri-apps/api/core";
import { normalizeRecordWithRelations } from "./tauri";
import type { RecordWithRelations } from "../types";

export type Revision = {
  version: number;
  saved_at: string;
  title: string | null;
  content: string | null;
  reason?: string;
};

export function listHistory(id: string, before: number | null) {
  return invoke<Revision[]>("list_note_history", { id, before });
}

export async function changeHistory(record: RecordWithRelations, version: number | null) {
  const row = await invoke<RecordWithRelations>("change_note_history", {
    id: record.id, expected: record.updated_at, version,
  });
  return normalizeRecordWithRelations(row);
}
