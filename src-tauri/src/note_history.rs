use crate::db::{self, Database};
use crate::errors::{AppError, AppResult};
use crate::models::RecordWithRelations;
use chrono::{DateTime, Utc};
use rusqlite::{params, Connection};
use serde::Serialize;
use tauri::{AppHandle, State};

#[derive(Serialize)]
pub struct Revision {
    version: i64,
    title: Option<String>,
    content: Option<String>,
    saved_at: String,
    reason: String,
}

#[tauri::command]
pub fn list_note_history(database: State<'_, Database>, id: String, before: Option<i64>) -> AppResult<Vec<Revision>> {
    let conn = database.conn.lock()?;
    let mut stmt = conn.prepare(
        "SELECT version,title,content,saved_at,reason FROM note_revisions
         WHERE note_id=?1 AND version<?2 ORDER BY version DESC LIMIT 20",
    )?;
    let rows = stmt.query_map(params![id,before.unwrap_or(i64::MAX)], |r| {
        Ok(Revision {version:r.get(0)?,title:r.get(1)?,content:r.get(2)?,saved_at:r.get(3)?,reason:r.get(4)?})
    })?;
    Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
}

fn change(conn: &Connection, id: &str, expected: DateTime<Utc>, version: Option<i64>) -> AppResult<RecordWithRelations> {
    let tx = conn.unchecked_transaction()?;
    let current = db::get_record(&tx, id)?;
    if current.updated_at != expected || !matches!(current.record_type, crate::models::RecordType::Note)
        || !matches!(current.status, crate::models::RecordStatus::Active) {
        return Err(AppError::State("笔记已变化，请重新打开后再试".into()));
    }
    if let Some(v) = version {
        let (title,content): (Option<String>,Option<String>) = tx.query_row(
            "SELECT title,content FROM note_revisions WHERE note_id=?1 AND version=?2",
            params![id,v], |r| Ok((r.get(0)?,r.get(1)?)))?;
        tx.execute("UPDATE records SET title=?2,content=?3,updated_at=?4 WHERE id=?1",
            params![id,title,content,Utc::now().to_rfc3339()])?;
    } else {
        tx.execute("INSERT INTO note_revisions(note_id,version,title,content,reason)
          VALUES(?1,1+COALESCE((SELECT MAX(version) FROM note_revisions WHERE note_id=?1),0),?2,?3,'manual')",
          params![id,current.title,current.content])?;
    }
    let record = db::get_record_with_relations(&tx,id)?;
    tx.commit()?;
    Ok(record)
}

#[tauri::command]
pub fn change_note_history(app: AppHandle, database: State<'_, Database>, id: String,
    expected: DateTime<Utc>, version: Option<i64>) -> AppResult<RecordWithRelations> {
    let record = change(&*database.conn.lock()?, &id, expected, version)?;
    if version.is_some() {
        crate::commands::emit_data_changed(&app)?;
    }
    Ok(record)
}
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn upgrade_existing_database_and_restore_without_losing_newer_text() -> AppResult<()> {
        let db = Connection::open_in_memory()?;
        db::run_migrations(&db)?;
        db.execute_batch("DROP TRIGGER note_revision_update;
            DROP TRIGGER note_revision_delete;
            DROP TABLE note_revisions;
            INSERT INTO records(id,type,title,content,source,status,created_at,updated_at)
            VALUES ('n','note','first','A','quick-text','active',
             '2026-01-01T00:00:00Z','2026-01-01T00:00:00Z');")?;
        db::run_migrations(&db)?;
        db::run_migrations(&db)?;
        let first = db::get_record(&db,"n")?;
        db.execute("UPDATE records SET content='B',updated_at='2026-02-01T00:00:00Z' WHERE id='n'", [])?;
        assert!(change(&db,"n",first.updated_at,Some(1)).is_err());
        let latest = db::get_record(&db,"n")?;
        change(&db,"n",latest.updated_at,None)?;
        let restored = change(&db,"n",latest.updated_at,Some(1))?;
        assert_eq!(restored.content.as_deref(),Some("A"));
        let previous = change(&db,"n",restored.updated_at,Some(3))?;
        assert_eq!(previous.content.as_deref(),Some("B"));
        Ok(())
    }
}
