use std::fs;
use std::path::{Path, PathBuf};

use image::RgbaImage;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut};

use crate::ai;
use crate::credentials;
use crate::db::{self, Database};
use crate::errors::{AppError, AppResult};
use crate::models::{
    AiProfile, AiResult, AiTaskRun, AttachmentRole, AttachmentType, ClipboardImageRequest,
    CreateAiResultRequest, CreateAttachmentRequest, CreateRecordRequest, CreateTaskRequest, Folder,
    ImportFilesRequest, KnowledgeMemoryDetail, KnowledgeMemoryItem, PetChatMessage, PetChatSession,
    Record, RecordFilter, RecordSource, RecordType, RecordWithRelations, RunAiTaskRequest,
    SettingsEntry, Tag, Task, TaskFilter, TaskPriority, TaskStatus, UnfinishedTaskItem,
    UpdateRecordRequest,
};
use crate::models::{CreateAiProfileRequest, UpdateAiProfileRequest};
use crate::screenshot;
use crate::windows;

// Stable command surface -- extend with new commands, never delete existing ones.

/// A single item in a batch reorder request: maps a task ID to its new sort position.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TaskSortOrder {
    pub task_id: String,
    pub sort_order: i64,
}

/// A single item in a batch record reorder request: maps a record ID to its
/// new sort position within a specific view (notes/tasks).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RecordSortOrder {
    pub record_id: String,
    pub sort_order: i64,
}

pub const DATA_CHANGED_EVENT: &str = "data-changed";
pub const SETTINGS_CHANGED_EVENT: &str = "settings-changed";

#[derive(Debug, Clone, Serialize)]
pub struct AiApiKeyStatus {
    pub configured: bool,
}

pub(crate) fn emit_data_changed(app: &AppHandle) -> AppResult<()> {
    app.emit(DATA_CHANGED_EVENT, ())
        .map_err(|error| AppError::State(error.to_string()))
}

/// Broadcast a settings change so every window can reload its settings
/// store (keeps theme / shortcuts / overlay prefs in sync across windows).
fn emit_settings_changed(app: &AppHandle) -> AppResult<()> {
    app.emit(SETTINGS_CHANGED_EVENT, ())
        .map_err(|error| AppError::State(error.to_string()))
}

fn import_files_impl(
    conn: &rusqlite::Connection,
    attachments_dir: &Path,
    request: &ImportFilesRequest,
) -> AppResult<Record> {
    let attachment_ids = request
        .paths
        .iter()
        .map(|path| persist_attachment_from_path(conn, attachments_dir, Path::new(path)))
        .collect::<AppResult<Vec<_>>>()?;

    let record = db::insert_record(
        conn,
        CreateRecordRequest {
            record_type: Some(if request.create_as_task {
                RecordType::Task
            } else {
                RecordType::Note
            }),
            title: Some(default_title_from_paths(&request.paths)),
            content: None,
            source: request.source,
            create_as_task: request.create_as_task,
            attachment_ids: vec![],
            folder_id: None,
        },
    )?;

    for (index, attachment_id) in attachment_ids.iter().enumerate() {
        db::link_attachment(
            conn,
            &record.id,
            attachment_id,
            AttachmentRole::Main,
            index as i64,
        )?;
    }

    if request.create_as_task {
        insert_default_task(conn, &record.id)?;
    }

    Ok(record)
}

#[tauri::command]
pub fn create_record(
    app: AppHandle,
    database: State<'_, Database>,
    mut request: CreateRecordRequest,
) -> AppResult<Record> {
    let record = {
        let conn = database.conn.lock()?;
        if request.create_as_task {
            request.record_type = Some(RecordType::Task);
        }

        let record = db::insert_record(&conn, request.clone())?;

        for (index, attachment_id) in request.attachment_ids.iter().enumerate() {
            db::link_attachment(
                &conn,
                &record.id,
                attachment_id,
                AttachmentRole::Main,
                index as i64,
            )?;
        }

        if request.create_as_task {
            insert_default_task(&conn, &record.id)?;
        }

        record
    };
    emit_data_changed(&app)?;
    Ok(record)
}

#[tauri::command]
pub fn import_files(
    app: AppHandle,
    database: State<'_, Database>,
    request: ImportFilesRequest,
) -> AppResult<Record> {
    if request.paths.is_empty() {
        return Err(AppError::Validation(
            "at least one file path is required".into(),
        ));
    }

    let record = {
        let conn = database.conn.lock()?;
        import_files_impl(&conn, &database.attachments_dir, &request)?
    };
    emit_data_changed(&app)?;
    Ok(record)
}

#[tauri::command]
pub fn import_clipboard_image(
    app: AppHandle,
    database: State<'_, Database>,
    request: ClipboardImageRequest,
) -> AppResult<Record> {
    let image =
        RgbaImage::from_raw(request.width, request.height, request.rgba).ok_or_else(|| {
            AppError::Validation("clipboard image buffer does not match width/height".into())
        })?;

    let file_path = save_rgba_image(&database.attachments_dir, &image)?;
    let path_string = file_path.to_string_lossy().into_owned();
    let record = {
        let conn = database.conn.lock()?;
        import_files_impl(
            &conn,
            &database.attachments_dir,
            &ImportFilesRequest {
                paths: vec![path_string],
                source: request.source,
                create_as_task: request.create_as_task,
            },
        )?
    };
    emit_data_changed(&app)?;
    Ok(record)
}

#[tauri::command]
pub fn save_clipboard_image(rgba: Vec<u8>, width: u32, height: u32) -> AppResult<String> {
    let image = RgbaImage::from_raw(width, height, rgba).ok_or_else(|| {
        AppError::Validation("clipboard image buffer does not match width/height".into())
    })?;

    let temp_dir = std::env::temp_dir();
    fs::create_dir_all(&temp_dir)?;
    let file_path = temp_dir.join(format!("drp-clip-{}.png", uuid::Uuid::new_v4()));
    image
        .save(&file_path)
        .map_err(|error| AppError::Io(error.to_string()))?;
    Ok(file_path.to_string_lossy().into_owned())
}

#[tauri::command]
pub fn add_attachments_to_record(
    app: AppHandle,
    database: State<'_, Database>,
    record_id: String,
    paths: Vec<String>,
) -> AppResult<Record> {
    if paths.is_empty() {
        return Err(AppError::Validation(
            "at least one file path is required".into(),
        ));
    }

    let record = {
        let conn = database.conn.lock()?;
        let existing = db::get_record_attachments(&conn, &record_id)?;
        let start_index = existing.len() as i64;

        for (offset, path) in paths.iter().enumerate() {
            let attachment_id =
                persist_attachment_from_path(&conn, &database.attachments_dir, Path::new(path))?;
            db::link_attachment(
                &conn,
                &record_id,
                &attachment_id,
                AttachmentRole::Reference,
                start_index + offset as i64,
            )?;
        }

        db::get_record(&conn, &record_id)?
    };
    emit_data_changed(&app)?;
    Ok(record)
}

#[tauri::command]
pub fn show_main_panel(app: AppHandle) -> AppResult<()> {
    windows::show_main_panel(&app)
}

#[tauri::command]
pub fn hide_window(app: AppHandle, label: String) -> AppResult<()> {
    if label.trim().is_empty() {
        return Err(AppError::Validation("window label is required".into()));
    }
    windows::hide_window(&app, &label)
}

#[tauri::command]
pub fn show_window(app: AppHandle, label: String) -> AppResult<()> {
    if label.trim().is_empty() {
        return Err(AppError::Validation("window label is required".into()));
    }
    windows::show_window(&app, &label)
}

/// Capture a region of the primary screen and save to the attachments directory.
/// Coordinates are in CSS/logical pixels (clientX/Y from the fullscreen overlay).
/// Returns the absolute path to the saved PNG.
#[tauri::command]
pub fn capture_screenshot(
    database: State<'_, Database>,
    x: u32,
    y: u32,
    width: u32,
    height: u32,
) -> AppResult<String> {
    let path = screenshot::capture_region(x, y, width, height, &database.attachments_dir)?;
    Ok(path.to_string_lossy().to_string())
}

/// Create a record with the screenshot as an attachment.
/// Called after the user confirms in the supplement box.
#[tauri::command]
pub fn save_screenshot_record(
    app: AppHandle,
    database: State<'_, Database>,
    content: Option<String>,
    screenshot_path: String,
    create_as_task: bool,
) -> AppResult<Record> {
    let record = {
        let conn = database.conn.lock()?;

        let record = db::insert_record(
            &conn,
            CreateRecordRequest {
                record_type: Some(if create_as_task {
                    RecordType::Task
                } else {
                    RecordType::Note
                }),
                title: None,
                content,
                source: RecordSource::BuiltInScreenshot,
                create_as_task,
                attachment_ids: vec![],
                folder_id: None,
            },
        )?;

        if create_as_task {
            insert_default_task(&conn, &record.id)?;
        }

        let path = Path::new(&screenshot_path);
        let hash = screenshot::compute_file_hash(path)?;

        let attachment = db::insert_attachment(
            &conn,
            CreateAttachmentRequest {
                file_type: AttachmentType::Screenshot,
                mime_type: "image/png".into(),
                local_path: screenshot_path,
                thumbnail_path: None,
                ocr_text: None,
                hash,
            },
        )?;

        db::link_attachment(
            &conn,
            &record.id,
            &attachment.id,
            crate::models::AttachmentRole::Main,
            0,
        )?;

        record
    };
    emit_data_changed(&app)?;
    Ok(record)
}

// ── Task 7: record & task browsing commands ──────────────────────────

#[tauri::command]
pub fn list_records(
    database: State<'_, Database>,
    filter: Option<RecordFilter>,
) -> AppResult<Vec<RecordWithRelations>> {
    let conn = database.conn.lock()?;
    let tag_ids = filter
        .as_ref()
        .and_then(|f| f.tag_ids.clone())
        .unwrap_or_default();
    let records = db::list_records_filtered(&conn, filter.as_ref(), &tag_ids)?;
    // Fetch the related task for each record so the list view can render
    // task status badges immediately without waiting for a click to load
    // the full detail. Attachments / AI results / tags stay lazy.
    let result: Vec<RecordWithRelations> = records
        .into_iter()
        .map(|record| {
            let task = db::get_task_for_record(&conn, &record.id).unwrap_or(None);
            let tags = db::list_record_tags(&conn, &record.id).unwrap_or_default();
            RecordWithRelations::from_record(record, task, vec![], vec![], vec![], vec![], tags)
        })
        .collect();
    Ok(result)
}

#[tauri::command]
pub fn get_record_detail(
    database: State<'_, Database>,
    id: String,
) -> AppResult<RecordWithRelations> {
    if id.trim().is_empty() {
        return Err(AppError::Validation("record id is required".into()));
    }
    let conn = database.conn.lock()?;
    db::get_record_with_relations(&conn, &id)
}

#[tauri::command]
pub fn list_knowledge_memory(database: State<'_, Database>) -> AppResult<Vec<KnowledgeMemoryItem>> {
    let conn = database.conn.lock()?;
    db::list_knowledge_memory(&conn)
}

#[tauri::command]
pub fn get_knowledge_memory_detail(
    database: State<'_, Database>,
    topic_id: String,
) -> AppResult<KnowledgeMemoryDetail> {
    if topic_id.trim().is_empty() {
        return Err(AppError::Validation(
            "knowledge topic id is required".into(),
        ));
    }
    let conn = database.conn.lock()?;
    db::get_knowledge_memory_detail(&conn, &topic_id)
}

#[tauri::command]
pub fn update_record(
    app: AppHandle,
    database: State<'_, Database>,
    id: String,
    update: UpdateRecordRequest,
) -> AppResult<Record> {
    if id.trim().is_empty() {
        return Err(AppError::Validation("record id is required".into()));
    }
    let record = {
        let conn = database.conn.lock()?;
        db::update_record(&conn, &id, update)?
    };
    emit_data_changed(&app)?;
    Ok(record)
}

#[tauri::command]
pub fn delete_record(app: AppHandle, database: State<'_, Database>, id: String) -> AppResult<()> {
    if id.trim().is_empty() {
        return Err(AppError::Validation("record id is required".into()));
    }
    {
        let conn = database.conn.lock()?;
        db::delete_record_physical(&conn, &id)?;
    }
    emit_data_changed(&app)?;
    Ok(())
}

#[tauri::command]
pub fn create_task(
    app: AppHandle,
    database: State<'_, Database>,
    request: CreateTaskRequest,
) -> AppResult<Task> {
    if request.record_id.trim().is_empty() {
        return Err(AppError::Validation("record id is required".into()));
    }
    let task = {
        let conn = database.conn.lock()?;
        db::create_task_for_record(&conn, request)?
    };
    emit_data_changed(&app)?;
    Ok(task)
}

#[tauri::command]
pub fn convert_record_to_task(
    app: AppHandle,
    database: State<'_, Database>,
    record_id: String,
) -> AppResult<Task> {
    if record_id.trim().is_empty() {
        return Err(AppError::Validation("record id is required".into()));
    }
    let task = {
        let conn = database.conn.lock()?;
        db::convert_record_to_task(&conn, &record_id)?
    };
    emit_data_changed(&app)?;
    Ok(task)
}

#[tauri::command]
pub fn list_tasks(
    database: State<'_, Database>,
    filter: Option<TaskFilter>,
) -> AppResult<Vec<Task>> {
    let conn = database.conn.lock()?;
    db::list_tasks_filtered(&conn, filter.as_ref())
}

#[tauri::command]
pub fn update_task_status(
    app: AppHandle,
    database: State<'_, Database>,
    task_id: String,
    status: TaskStatus,
) -> AppResult<Task> {
    if task_id.trim().is_empty() {
        return Err(AppError::Validation("task id is required".into()));
    }
    let task = {
        let conn = database.conn.lock()?;
        db::update_task_status(&conn, &task_id, status)?
    };
    emit_data_changed(&app)?;
    Ok(task)
}

#[tauri::command]
pub fn update_task_priority(
    app: AppHandle,
    database: State<'_, Database>,
    task_id: String,
    priority: TaskPriority,
) -> AppResult<Task> {
    if task_id.trim().is_empty() {
        return Err(AppError::Validation("task id is required".into()));
    }
    let task = {
        let conn = database.conn.lock()?;
        db::update_task_priority(&conn, &task_id, priority)?
    };
    emit_data_changed(&app)?;
    Ok(task)
}

/// 前端 Tauri 命令：更新任务截止日期。
///
/// `due_at` 应为 RFC 3339 格式（如 `"2026-06-14T00:00:00Z"`），
/// 前端在 `lib/tauri.ts` 中将纯日期补上 `T00:00:00Z` 后缀后再调用此命令。
/// 传 `null` 表示清除截止日期。
#[tauri::command]
pub fn update_task_due_at(
    app: AppHandle,
    database: State<'_, Database>,
    task_id: String,
    due_at: Option<String>,
) -> AppResult<Task> {
    if task_id.trim().is_empty() {
        return Err(AppError::Validation("task id is required".into()));
    }
    let due_at = due_at
        .map(|s| {
            chrono::DateTime::parse_from_rfc3339(&s)
                .map_err(|e| AppError::Validation(format!("invalid due_at date: {e}")))
                .map(|dt| dt.with_timezone(&chrono::Utc))
        })
        .transpose()?;
    let conn = database.conn.lock()?;
    let task = db::update_task_due_at(&conn, &task_id, due_at)?;
    emit_data_changed(&app)?;
    Ok(task)
}

#[tauri::command]
pub fn remove_task(
    app: AppHandle,
    database: State<'_, Database>,
    task_id: String,
) -> AppResult<Task> {
    if task_id.trim().is_empty() {
        return Err(AppError::Validation("task id is required".into()));
    }
    let task = {
        let conn = database.conn.lock()?;
        db::remove_task(&conn, &task_id)?
    };
    emit_data_changed(&app)?;
    Ok(task)
}

/// 更新任务的重复规则（或清除）。
///
/// `repeat_rule` 为 JSON 字符串，例如 `{"type":"daily"}`，
/// 传 `null` 清除重复规则。
#[tauri::command]
pub fn update_task_repeat_rule(
    app: AppHandle,
    database: State<'_, Database>,
    task_id: String,
    repeat_rule: Option<String>,
) -> AppResult<Task> {
    if task_id.trim().is_empty() {
        return Err(AppError::Validation("task id is required".into()));
    }
    let task = {
        let conn = database.conn.lock()?;
        db::update_task_repeat_rule(&conn, &task_id, repeat_rule.as_deref())?
    };
    emit_data_changed(&app)?;
    Ok(task)
}

/// Return all unfinished tasks (todo / doing) with linked record fields
/// and attachment count, ordered by most-recently-updated first.
#[tauri::command]
pub fn list_unfinished_tasks(database: State<'_, Database>) -> AppResult<Vec<UnfinishedTaskItem>> {
    let conn = database.conn.lock()?;
    db::list_unfinished_tasks(&conn)
}

#[tauri::command]
pub fn list_pet_chat_sessions(
    database: State<'_, Database>,
    limit: Option<i64>,
) -> AppResult<Vec<PetChatSession>> {
    let conn = database.conn.lock()?;
    db::list_pet_chat_sessions(&conn, limit.map(|value| value.clamp(1, 1000)).unwrap_or(-1))
}

#[tauri::command]
pub fn count_pet_chat_sessions(database: State<'_, Database>) -> AppResult<i64> {
    let conn = database.conn.lock()?;
    db::count_pet_chat_sessions(&conn)
}

#[tauri::command]
pub fn update_pet_chat_session_title(
    database: State<'_, Database>,
    session_id: String,
    title: String,
) -> AppResult<PetChatSession> {
    let conn = database.conn.lock()?;
    db::update_pet_chat_session_title(&conn, &session_id, &title)
}

#[tauri::command]
pub async fn generate_pet_chat_title(
    database: State<'_, Database>,
    session_id: String,
    user_message: String,
    assistant_reply: String,
    profile_id: Option<String>,
    model: Option<String>,
) -> AppResult<String> {
    ai::generate_pet_chat_title(
        &database,
        &session_id,
        &user_message,
        &assistant_reply,
        profile_id.as_deref(),
        model.as_deref(),
    )
    .await
}

#[tauri::command]
pub fn delete_pet_chat_session(database: State<'_, Database>, session_id: String) -> AppResult<()> {
    let conn = database.conn.lock()?;
    db::delete_pet_chat_session(&conn, &session_id)
}

#[tauri::command]
pub fn get_latest_pet_chat_session(
    database: State<'_, Database>,
) -> AppResult<Option<PetChatSession>> {
    let conn = database.conn.lock()?;
    db::get_latest_pet_chat_session(&conn)
}

#[tauri::command]
pub fn list_pet_chat_messages(
    database: State<'_, Database>,
    session_id: String,
) -> AppResult<Vec<PetChatMessage>> {
    if session_id.trim().is_empty() {
        return Err(AppError::Validation("session id is required".into()));
    }
    let conn = database.conn.lock()?;
    db::list_pet_chat_messages(&conn, &session_id)
}

/// Reorder tasks by updating their `sort_order` values.
///
/// Accepts a list of `{ task_id: String, sort_order: i64 }` objects and
/// batch-updates each task's `sort_order` in a single transaction.
#[tauri::command]
pub fn reorder_tasks(database: State<'_, Database>, order: Vec<TaskSortOrder>) -> AppResult<()> {
    let conn = database.conn.lock()?;
    let order_tuples: Vec<(String, i64)> = order
        .iter()
        .map(|o| (o.task_id.clone(), o.sort_order))
        .collect();
    db::reorder_tasks(&conn, &order_tuples)
}

/// Reorder records within a single view (notes/tasks) by updating their
/// per-view `sort_order` values.
///
/// Accepts a `view_key` ("notes" or "tasks") and a list of
/// `{ record_id, sort_order }` objects. Batch-updates each record's
/// sort_order for that view in a single transaction.
#[tauri::command]
pub fn reorder_records(
    database: State<'_, Database>,
    view_key: String,
    order: Vec<RecordSortOrder>,
) -> AppResult<()> {
    let conn = database.conn.lock()?;
    let order_tuples: Vec<(String, i64)> = order
        .iter()
        .map(|o| (o.record_id.clone(), o.sort_order))
        .collect();
    db::reorder_records(&conn, &view_key, &order_tuples)
}

// ── Folder commands ─────────────────────────────────────────────

#[tauri::command]
pub fn list_folders(database: State<'_, Database>) -> AppResult<Vec<Folder>> {
    let conn = database.conn.lock()?;
    db::list_folders(&conn)
}

#[tauri::command]
pub fn create_folder(
    app: AppHandle,
    database: State<'_, Database>,
    name: String,
) -> AppResult<Folder> {
    if name.trim().is_empty() {
        return Err(AppError::Validation("folder name is required".into()));
    }
    let folder = {
        let conn = database.conn.lock()?;
        db::create_folder(&conn, name.trim())?
    };
    emit_data_changed(&app)?;
    Ok(folder)
}

#[tauri::command]
pub fn rename_folder(
    app: AppHandle,
    database: State<'_, Database>,
    id: String,
    name: String,
) -> AppResult<Folder> {
    if id.trim().is_empty() {
        return Err(AppError::Validation("folder id is required".into()));
    }
    if name.trim().is_empty() {
        return Err(AppError::Validation("folder name is required".into()));
    }
    let folder = {
        let conn = database.conn.lock()?;
        db::rename_folder(&conn, &id, name.trim())?
    };
    emit_data_changed(&app)?;
    Ok(folder)
}

#[tauri::command]
pub fn delete_folder(app: AppHandle, database: State<'_, Database>, id: String) -> AppResult<()> {
    if id.trim().is_empty() {
        return Err(AppError::Validation("folder id is required".into()));
    }
    {
        let conn = database.conn.lock()?;
        db::delete_folder(&conn, &id)?;
    }
    emit_data_changed(&app)?;
    Ok(())
}

#[tauri::command]
pub fn move_task_to_folder(
    app: AppHandle,
    database: State<'_, Database>,
    task_id: String,
    folder_id: Option<String>,
) -> AppResult<()> {
    if task_id.trim().is_empty() {
        return Err(AppError::Validation("task id is required".into()));
    }
    {
        let conn = database.conn.lock()?;
        db::move_task_to_folder(&conn, &task_id, folder_id.as_deref())?;
    }
    emit_data_changed(&app)?;
    Ok(())
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FolderSortOrder {
    pub id: String,
    pub sort_order: i64,
}

#[tauri::command]
pub fn reorder_folders(
    database: State<'_, Database>,
    order: Vec<FolderSortOrder>,
) -> AppResult<()> {
    let conn = database.conn.lock()?;
    let order_tuples: Vec<(String, i64)> =
        order.iter().map(|o| (o.id.clone(), o.sort_order)).collect();
    db::reorder_folders(&conn, &order_tuples)
}

#[tauri::command]
pub fn list_note_folders(database: State<'_, Database>) -> AppResult<Vec<Folder>> {
    let conn = database.conn.lock()?;
    db::list_note_folders(&conn)
}

#[tauri::command]
pub fn create_note_folder(
    app: AppHandle,
    database: State<'_, Database>,
    name: String,
    parent_id: Option<String>,
) -> AppResult<Folder> {
    if name.trim().is_empty() {
        return Err(AppError::Validation("folder name is required".into()));
    }
    let folder = {
        let conn = database.conn.lock()?;
        db::create_note_folder(&conn, name.trim(), parent_id.as_deref())?
    };
    emit_data_changed(&app)?;
    Ok(folder)
}

#[tauri::command]
pub fn rename_note_folder(
    app: AppHandle,
    database: State<'_, Database>,
    id: String,
    name: String,
) -> AppResult<Folder> {
    if id.trim().is_empty() {
        return Err(AppError::Validation("folder id is required".into()));
    }
    if name.trim().is_empty() {
        return Err(AppError::Validation("folder name is required".into()));
    }
    let folder = {
        let conn = database.conn.lock()?;
        db::rename_note_folder(&conn, &id, name.trim())?
    };
    emit_data_changed(&app)?;
    Ok(folder)
}

#[tauri::command]
pub fn move_note_folder(
    app: AppHandle,
    database: State<'_, Database>,
    id: String,
    parent_id: Option<String>,
) -> AppResult<()> {
    if id.trim().is_empty() {
        return Err(AppError::Validation("folder id is required".into()));
    }
    {
        let conn = database.conn.lock()?;
        db::move_note_folder(&conn, &id, parent_id.as_deref())?;
    }
    emit_data_changed(&app)?;
    Ok(())
}

#[tauri::command]
pub fn delete_note_folder(
    app: AppHandle,
    database: State<'_, Database>,
    id: String,
) -> AppResult<()> {
    if id.trim().is_empty() {
        return Err(AppError::Validation("folder id is required".into()));
    }
    {
        let conn = database.conn.lock()?;
        db::delete_note_folder(&conn, &id)?;
    }
    emit_data_changed(&app)?;
    Ok(())
}

#[tauri::command]
pub fn reorder_note_folders(
    database: State<'_, Database>,
    order: Vec<FolderSortOrder>,
) -> AppResult<()> {
    let conn = database.conn.lock()?;
    let order_tuples: Vec<(String, i64)> = order
        .iter()
        .map(|item| (item.id.clone(), item.sort_order))
        .collect();
    db::reorder_note_folders(&conn, &order_tuples)
}

#[tauri::command]
pub fn move_note_to_folder(
    app: AppHandle,
    database: State<'_, Database>,
    record_id: String,
    folder_id: Option<String>,
) -> AppResult<()> {
    if record_id.trim().is_empty() {
        return Err(AppError::Validation("record id is required".into()));
    }
    {
        let conn = database.conn.lock()?;
        db::move_note_to_folder(&conn, &record_id, folder_id.as_deref())?;
    }
    emit_data_changed(&app)?;
    Ok(())
}

// ── Tag commands ─────────────────────────────────────────────────

#[tauri::command]
pub fn create_tag(
    app: AppHandle,
    database: State<'_, Database>,
    name: String,
    color: Option<String>,
) -> Result<Tag, String> {
    if name.trim().is_empty() {
        return Err("tag name is required".to_string());
    }
    let tag = database
        .conn
        .lock()
        .map_err(|e| e.to_string())
        .and_then(|conn| {
            db::create_tag(&conn, name.trim(), color.as_deref()).map_err(|e| e.to_string())
        })?;
    emit_data_changed(&app).map_err(|e| e.to_string())?;
    Ok(tag)
}

#[tauri::command]
pub fn list_tags(database: State<'_, Database>) -> Result<Vec<Tag>, String> {
    database
        .conn
        .lock()
        .map_err(|e| e.to_string())
        .and_then(|conn| db::list_tags(&conn).map_err(|e| e.to_string()))
}

#[tauri::command]
pub fn update_tag(
    app: AppHandle,
    database: State<'_, Database>,
    id: String,
    name: Option<String>,
    color: Option<Option<String>>,
) -> Result<Tag, String> {
    if id.trim().is_empty() {
        return Err("tag id is required".to_string());
    }
    let tag = database
        .conn
        .lock()
        .map_err(|e| e.to_string())
        .and_then(|conn| {
            db::update_tag(
                &conn,
                &id,
                name.as_deref(),
                color.as_ref().map(|c| c.as_deref()),
            )
            .map_err(|e| e.to_string())
        })?;
    emit_data_changed(&app).map_err(|e| e.to_string())?;
    Ok(tag)
}

#[tauri::command]
pub fn delete_tag(app: AppHandle, database: State<'_, Database>, id: String) -> Result<(), String> {
    if id.trim().is_empty() {
        return Err("tag id is required".to_string());
    }
    database
        .conn
        .lock()
        .map_err(|e| e.to_string())
        .and_then(|conn| db::delete_tag(&conn, &id).map_err(|e| e.to_string()))?;
    emit_data_changed(&app).map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
pub fn set_record_tags(
    app: AppHandle,
    database: State<'_, Database>,
    record_id: String,
    tag_ids: Vec<String>,
) -> Result<(), String> {
    if record_id.trim().is_empty() {
        return Err("record id is required".to_string());
    }
    database
        .conn
        .lock()
        .map_err(|e| e.to_string())
        .and_then(|conn| {
            db::set_record_tags(&conn, &record_id, &tag_ids).map_err(|e| e.to_string())
        })?;
    emit_data_changed(&app).map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
pub fn list_record_tags(
    database: State<'_, Database>,
    record_id: String,
) -> Result<Vec<Tag>, String> {
    if record_id.trim().is_empty() {
        return Err("record id is required".to_string());
    }
    database
        .conn
        .lock()
        .map_err(|e| e.to_string())
        .and_then(|conn| db::list_record_tags(&conn, &record_id).map_err(|e| e.to_string()))
}

// ── Task 9: pet window commands ──────────────────────────────────────

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PetPosition {
    pub x: u32,
    pub y: u32,
}

/// Retrieve saved pet window position from settings.
/// Returns None if no position has been saved yet.
#[tauri::command]
pub fn get_pet_position(database: State<'_, Database>) -> AppResult<Option<PetPosition>> {
    let conn = database.conn.lock()?;
    let x_raw = db::get_setting(&conn, "pet_position_x")?;
    let y_raw = db::get_setting(&conn, "pet_position_y")?;
    match (x_raw, y_raw) {
        (Some(x_entry), Some(y_entry)) => {
            let x: u32 = x_entry
                .value
                .parse()
                .map_err(|_| AppError::State("invalid pet_position_x".into()))?;
            let y: u32 = y_entry
                .value
                .parse()
                .map_err(|_| AppError::State("invalid pet_position_y".into()))?;
            Ok(Some(PetPosition { x, y }))
        }
        _ => Ok(None),
    }
}

/// Persist pet window position to settings for restoration on next launch.
#[tauri::command]
pub fn set_pet_position(database: State<'_, Database>, x: u32, y: u32) -> AppResult<()> {
    let conn = database.conn.lock()?;
    db::set_setting(&conn, "pet_position_x", &x.to_string())?;
    db::set_setting(&conn, "pet_position_y", &y.to_string())?;
    Ok(())
}

/// Toggle pet window visibility from the frontend.
#[tauri::command]
pub fn toggle_pet_window(app: AppHandle) -> AppResult<()> {
    windows::toggle_pet(&app)
}

// ── Task 10: settings commands ──────────────────────────────────────

/// Return all settings entries.
#[tauri::command]
pub fn get_all_settings(database: State<'_, Database>) -> AppResult<Vec<SettingsEntry>> {
    let conn = database.conn.lock()?;
    db::get_all_settings_with_defaults(&conn)
}

fn ensure_legacy_ai_profile(database: &Database) -> AppResult<()> {
    let conn = database.conn.lock()?;
    if !db::list_ai_profiles(&conn)?.is_empty() {
        return Ok(());
    }
    let provider = db::get_setting_or(&conn, "ai_provider", "claude")?;
    let model = db::get_setting_or(&conn, "ai_model", "claude-sonnet-4-20250514")?;
    let base_url = db::get_setting_or(&conn, "ai_base_url", "")?;
    let profile = db::create_ai_profile(
        &conn,
        &CreateAiProfileRequest {
            name: "迁移的当前配置".into(),
            provider,
            base_url: (!base_url.trim().is_empty()).then_some(base_url),
            default_model: model.clone(),
            models: vec![model],
            enabled: true,
        },
    )?;

    if let Some(key) = credentials::get_ai_api_key()? {
        credentials::set_ai_profile_api_key(&profile.id, &key)?;
        credentials::clear_ai_api_key()?;
    }
    db::set_setting(&conn, "ai_default_profile_id", &profile.id)?;
    db::delete_setting(&conn, "ai_api_key")?;
    db::delete_setting(&conn, "claude_api_key")?;
    Ok(())
}

#[tauri::command]
pub fn list_ai_profiles(database: State<'_, Database>) -> AppResult<Vec<AiProfile>> {
    ensure_legacy_ai_profile(&database)?;
    let conn = database.conn.lock()?;
    let mut profiles = db::list_ai_profiles(&conn)?;
    for profile in &mut profiles {
        profile.api_key_configured = credentials::get_ai_profile_api_key(&profile.id)?.is_some()
            || profile.base_url.is_some();
    }
    Ok(profiles)
}

#[tauri::command]
pub fn create_ai_profile(
    app: AppHandle,
    database: State<'_, Database>,
    request: CreateAiProfileRequest,
    api_key: Option<String>,
) -> AppResult<AiProfile> {
    let conn = database.conn.lock()?;
    let profile = db::create_ai_profile(&conn, &request)?;
    let should_set_default = db::get_setting(&conn, "ai_default_profile_id")?
        .map(|entry| entry.value.trim().is_empty())
        .unwrap_or(true);
    if should_set_default {
        db::set_setting(&conn, "ai_default_profile_id", &profile.id)?;
    }
    drop(conn);
    let has_api_key = api_key
        .as_ref()
        .is_some_and(|value| !value.trim().is_empty());
    if let Some(key) = api_key.as_deref().filter(|value| !value.trim().is_empty()) {
        credentials::set_ai_profile_api_key(&profile.id, key)?;
    }
    emit_settings_changed(&app)?;
    Ok(AiProfile {
        api_key_configured: has_api_key || request.base_url.is_some(),
        ..profile
    })
}

#[tauri::command]
pub fn update_ai_profile(
    app: AppHandle,
    database: State<'_, Database>,
    profile_id: String,
    request: UpdateAiProfileRequest,
) -> AppResult<()> {
    let conn = database.conn.lock()?;
    db::update_ai_profile(&conn, &profile_id, &request)?;
    emit_settings_changed(&app)?;
    Ok(())
}

#[tauri::command]
pub fn delete_ai_profile(
    app: AppHandle,
    database: State<'_, Database>,
    profile_id: String,
) -> AppResult<()> {
    let conn = database.conn.lock()?;
    db::delete_ai_profile(&conn, &profile_id)?;
    drop(conn);
    credentials::clear_ai_profile_api_key(&profile_id)?;
    emit_settings_changed(&app)?;
    Ok(())
}

#[tauri::command]
pub fn set_ai_profile_api_key(app: AppHandle, profile_id: String, value: String) -> AppResult<()> {
    credentials::set_ai_profile_api_key(&profile_id, &value)?;
    emit_settings_changed(&app)?;
    Ok(())
}

#[tauri::command]
pub fn clear_ai_profile_api_key(app: AppHandle, profile_id: String) -> AppResult<()> {
    credentials::clear_ai_profile_api_key(&profile_id)?;
    emit_settings_changed(&app)?;
    Ok(())
}

/// Upsert a single setting by key/value.
#[tauri::command]
pub fn update_setting(
    app: AppHandle,
    database: State<'_, Database>,
    key: String,
    value: String,
) -> AppResult<()> {
    if key.trim().is_empty() {
        return Err(AppError::Validation("setting key is required".into()));
    }
    if matches!(key.as_str(), "ai_api_key" | "claude_api_key") {
        return Err(AppError::Validation(
            "AI API keys must be managed through secure credential storage".into(),
        ));
    }
    let conn = database.conn.lock()?;
    db::set_setting(&conn, &key, &value)?;
    emit_settings_changed(&app)?;
    Ok(())
}

/// Return only whether an AI API key is stored in the OS credential manager.
#[tauri::command]
pub fn get_ai_api_key_status() -> AppResult<AiApiKeyStatus> {
    Ok(AiApiKeyStatus {
        configured: credentials::get_ai_api_key()?.is_some(),
    })
}

/// Store the AI API key in the OS credential manager, never in SQLite.
#[tauri::command]
pub fn set_ai_api_key(
    app: AppHandle,
    database: State<'_, Database>,
    value: String,
) -> AppResult<()> {
    credentials::set_ai_api_key(&value)?;
    let conn = database.conn.lock()?;
    db::delete_setting(&conn, "ai_api_key")?;
    db::delete_setting(&conn, "claude_api_key")?;
    emit_settings_changed(&app)?;
    Ok(())
}

/// Explicitly remove the AI API key from the OS credential manager.
#[tauri::command]
pub fn clear_ai_api_key(app: AppHandle, database: State<'_, Database>) -> AppResult<()> {
    credentials::clear_ai_api_key()?;
    let conn = database.conn.lock()?;
    db::delete_setting(&conn, "ai_api_key")?;
    db::delete_setting(&conn, "claude_api_key")?;
    emit_settings_changed(&app)?;
    Ok(())
}

/// Delete all settings entries.
#[tauri::command]
pub fn reset_settings(app: AppHandle, database: State<'_, Database>) -> AppResult<()> {
    let conn = database.conn.lock()?;
    db::delete_all_settings(&conn)?;
    emit_settings_changed(&app)?;
    Ok(())
}

// ── Editable global shortcuts ───────────────────────────────────────

/// Persist a new accelerator for the named shortcut and attempt dynamic
/// re-registration.  Returns a structured result the frontend can use to
/// show success or display a conflict message.
#[tauri::command]
pub fn set_shortcut(
    app: AppHandle,
    database: State<'_, Database>,
    shortcut_state: State<'_, crate::ShortcutState>,
    name: String,
    accelerator: String,
) -> SetShortcutResult {
    // Parse the accelerator string first so we fail fast on bad input.
    let new_shortcut: Shortcut = match accelerator.parse() {
        Ok(s) => s,
        Err(e) => {
            return SetShortcutResult {
                ok: false,
                error: Some(format!("invalid shortcut: {e}")),
            }
        }
    };

    match name.as_str() {
        "quick_capture_shortcut" => {
            let old_accel = shortcut_state
                .quick_capture
                .lock()
                .map(|g| g.clone())
                .unwrap_or_default();

            // Register the new shortcut first; if it conflicts the old one
            // stays registered so the user isn't left without a working shortcut.
            match app
                .global_shortcut()
                .on_shortcut(new_shortcut, |app, _shortcut, event| {
                    if event.state == tauri_plugin_global_shortcut::ShortcutState::Pressed {
                        let _ = windows::show_quick_input(app);
                    }
                }) {
                Ok(_) => {
                    // New shortcut registered — unregister the old one (best-effort).
                    if let Ok(old) = old_accel.parse::<Shortcut>() {
                        let _ = app.global_shortcut().unregister(old);
                    }
                    // Persist to DB and update in-memory state.
                    persist_and_update(
                        &database,
                        &shortcut_state,
                        "quick_capture_shortcut",
                        &accelerator,
                    );
                    let _ = emit_settings_changed(&app);
                    SetShortcutResult {
                        ok: true,
                        error: None,
                    }
                }
                Err(e) => SetShortcutResult {
                    ok: false,
                    error: Some(e.to_string()),
                },
            }
        }
        "screenshot_shortcut" => {
            let old_accel = shortcut_state
                .screenshot
                .lock()
                .map(|g| g.clone())
                .unwrap_or_default();

            match app
                .global_shortcut()
                .on_shortcut(new_shortcut, |app, _shortcut, event| {
                    if event.state == tauri_plugin_global_shortcut::ShortcutState::Pressed {
                        let _ = windows::show_window(app, windows::SCREENSHOT_OVERLAY_LABEL);
                    }
                }) {
                Ok(_) => {
                    if let Ok(old) = old_accel.parse::<Shortcut>() {
                        let _ = app.global_shortcut().unregister(old);
                    }
                    persist_and_update(
                        &database,
                        &shortcut_state,
                        "screenshot_shortcut",
                        &accelerator,
                    );
                    let _ = emit_settings_changed(&app);
                    SetShortcutResult {
                        ok: true,
                        error: None,
                    }
                }
                Err(e) => SetShortcutResult {
                    ok: false,
                    error: Some(e.to_string()),
                },
            }
        }
        "recording_shortcut" => {
            let old_accel = shortcut_state
                .recording
                .lock()
                .map(|g| g.clone())
                .unwrap_or_default();

            match app
                .global_shortcut()
                .on_shortcut(new_shortcut, |app, _shortcut, event| {
                    if event.state == tauri_plugin_global_shortcut::ShortcutState::Pressed {
                        let data_dir = match app.path().app_local_data_dir() {
                            Ok(dir) => dir,
                            Err(error) => {
                                crate::emit_recording_error(app, error.to_string());
                                return;
                            }
                        };
                        if let Err(error) = crate::audio::toggle_recording(app, &data_dir) {
                            crate::emit_recording_error(app, error.to_string());
                        }
                    }
                }) {
                Ok(_) => {
                    if let Ok(old) = old_accel.parse::<Shortcut>() {
                        let _ = app.global_shortcut().unregister(old);
                    }
                    persist_and_update(
                        &database,
                        &shortcut_state,
                        "recording_shortcut",
                        &accelerator,
                    );
                    let _ = emit_settings_changed(&app);
                    SetShortcutResult {
                        ok: true,
                        error: None,
                    }
                }
                Err(e) => SetShortcutResult {
                    ok: false,
                    error: Some(e.to_string()),
                },
            }
        }
        _ => SetShortcutResult {
            ok: false,
            error: Some(format!("unknown shortcut name: {name}")),
        },
    }
}

/// Persist a shortcut accelerator to the settings table and update
/// the in-memory `ShortcutState` so subsequent reads are consistent.
fn persist_and_update(
    database: &State<'_, Database>,
    shortcut_state: &State<'_, crate::ShortcutState>,
    name: &str,
    accelerator: &str,
) {
    if let Ok(conn) = database.conn.lock() {
        let _ = db::set_setting(&conn, name, accelerator);
    }
    match name {
        "quick_capture_shortcut" => {
            if let Ok(mut g) = shortcut_state.quick_capture.lock() {
                *g = accelerator.to_string();
            }
        }
        "screenshot_shortcut" => {
            if let Ok(mut g) = shortcut_state.screenshot.lock() {
                *g = accelerator.to_string();
            }
        }
        "recording_shortcut" => {
            if let Ok(mut g) = shortcut_state.recording.lock() {
                *g = accelerator.to_string();
            }
        }
        _ => {}
    }
}

// ── Task 10: AI enhancement commands ────────────────────────────────

/// Store a pre-computed AI result (trivial wrapper around insert_ai_result).
#[tauri::command]
pub fn create_ai_result(
    app: AppHandle,
    database: State<'_, Database>,
    request: CreateAiResultRequest,
) -> AppResult<AiResult> {
    if request.record_id.trim().is_empty() {
        return Err(AppError::Validation("record id is required".into()));
    }
    let result = {
        let conn = database.conn.lock()?;
        db::insert_ai_result(&conn, request)?
    };
    emit_data_changed(&app)?;
    Ok(result)
}

#[tauri::command]
pub async fn run_ai_task(
    app: AppHandle,
    database: State<'_, Database>,
    request: RunAiTaskRequest,
) -> AppResult<AiTaskRun> {
    let result = crate::ai::run_task(&database, request).await?;
    emit_data_changed(&app)?;
    Ok(result)
}

/// Legacy compatibility path for the old single-record AI analysis command.
#[tauri::command]
pub async fn request_ai_enhancement(
    database: State<'_, Database>,
    record_id: String,
) -> AppResult<AiResult> {
    if record_id.trim().is_empty() {
        return Err(AppError::Validation("record id is required".into()));
    }

    let request = RunAiTaskRequest {
        task_type: crate::models::AiTaskType::LearningAnalysis,
        payload: serde_json::json!({
            "recordId": record_id,
            "includeRelatedTasks": true,
            "interactionMode": "prepare"
        }),
    };

    let task_run = crate::ai::run_task(&database, request).await?;
    let source_record_id = task_run.source_record_id.ok_or_else(|| {
        AppError::State("learning analysis did not return a source_record_id".into())
    })?;

    let conn = database.conn.lock()?;
    db::get_ai_results_for_record(&conn, &source_record_id)?
        .into_iter()
        .next()
        .ok_or_else(|| AppError::NotFound(format!("ai_result for record {}", source_record_id)))
}

#[tauri::command]
pub async fn trigger_ai_analysis(
    database: State<'_, Database>,
    record_id: String,
    _trigger_mode: Option<String>,
) -> AppResult<AiResult> {
    request_ai_enhancement(database, record_id).await
}

fn insert_default_task(conn: &rusqlite::Connection, record_id: &str) -> AppResult<()> {
    db::insert_task(
        conn,
        CreateTaskRequest {
            record_id: record_id.to_string(),
            task_status: None,
            priority: None,
            due_at: None,
            remind_at: None,
            repeat_rule: None,
        },
    )?;
    Ok(())
}

fn persist_attachment_from_path(
    conn: &rusqlite::Connection,
    attachments_dir: &Path,
    source_path: &Path,
) -> AppResult<String> {
    if !source_path.exists() {
        return Err(AppError::NotFound(format!(
            "attachment source path {}",
            source_path.display()
        )));
    }

    let extension = source_path
        .extension()
        .and_then(|value| value.to_str())
        .map(|value| value.to_ascii_lowercase())
        .unwrap_or_default();

    let target_name = if extension.is_empty() {
        uuid::Uuid::new_v4().to_string()
    } else {
        format!("{}.{}", uuid::Uuid::new_v4(), extension)
    };

    let target_path = attachments_dir.join(target_name);
    fs::copy(source_path, &target_path)?;

    let attachment = db::insert_attachment(
        conn,
        CreateAttachmentRequest {
            file_type: infer_attachment_type(source_path),
            mime_type: infer_mime_type(source_path),
            local_path: target_path.to_string_lossy().into_owned(),
            thumbnail_path: None,
            ocr_text: None,
            hash: screenshot::compute_file_hash(&target_path)?,
        },
    )?;

    Ok(attachment.id)
}

fn save_rgba_image(attachments_dir: &Path, image: &RgbaImage) -> AppResult<PathBuf> {
    fs::create_dir_all(attachments_dir)?;
    let file_path = attachments_dir.join(format!("{}.png", uuid::Uuid::new_v4()));
    image
        .save(&file_path)
        .map_err(|error| AppError::Io(error.to_string()))?;
    Ok(file_path)
}

fn default_title_from_paths(paths: &[String]) -> String {
    if paths.len() == 1 {
        Path::new(&paths[0])
            .file_name()
            .and_then(|value| value.to_str())
            .map(|value| value.to_string())
            .unwrap_or_else(|| "Imported attachment".into())
    } else {
        format!("Imported {} attachments", paths.len())
    }
}

fn infer_attachment_type(path: &Path) -> AttachmentType {
    match path
        .extension()
        .and_then(|value| value.to_str())
        .map(|value| value.to_ascii_lowercase())
        .as_deref()
    {
        Some("png" | "jpg" | "jpeg" | "gif" | "bmp" | "webp") => AttachmentType::Image,
        _ => AttachmentType::File,
    }
}

fn infer_mime_type(path: &Path) -> String {
    match path
        .extension()
        .and_then(|value| value.to_str())
        .map(|value| value.to_ascii_lowercase())
        .as_deref()
    {
        Some("png") => "image/png",
        Some("jpg" | "jpeg") => "image/jpeg",
        Some("gif") => "image/gif",
        Some("bmp") => "image/bmp",
        Some("webp") => "image/webp",
        Some("pdf") => "application/pdf",
        Some("txt") => "text/plain",
        Some("md") => "text/markdown",
        _ => "application/octet-stream",
    }
    .into()
}

/// Structured result returned by `set_shortcut`.
/// Frontend uses `ok` to determine success and `error` for user-facing messages.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SetShortcutResult {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn set_shortcut_result_ok_serializes() {
        let result = SetShortcutResult {
            ok: true,
            error: None,
        };
        let json = serde_json::to_string(&result).expect("serialize");
        assert_eq!(json, r#"{"ok":true}"#);
    }

    #[test]
    fn set_shortcut_result_error_serializes() {
        let result = SetShortcutResult {
            ok: false,
            error: Some("HotKey already registered".into()),
        };
        let json = serde_json::to_string(&result).expect("serialize");
        assert_eq!(json, r#"{"ok":false,"error":"HotKey already registered"}"#);
    }
}
