mod ai;
mod audio;
mod commands;
mod credentials;
mod db;
mod errors;
mod models;
mod note_history;
mod screenshot;
mod single_instance;
mod windows;

use std::sync::Mutex;

use tauri::menu::{IsMenuItem, Menu, MenuItem};
use tauri::Emitter;
use tauri::Manager;
use tauri::WindowEvent;
// 引入 Image 类型
use tauri::image::Image;
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut};

/// Tracks the currently-active shortcut accelerators so `set_shortcut`
/// can unregister the old accelerator before registering the new one.
pub struct ShortcutState {
    pub quick_capture: Mutex<String>,
    pub screenshot: Mutex<String>,
    pub recording: Mutex<String>,
}

fn register_shortcut_best_effort<F>(shortcut_name: &str, register: F) -> Result<(), String>
where
    F: FnOnce() -> Result<(), String>,
{
    match register() {
        Ok(()) => Ok(()),
        Err(error) => {
            eprintln!(
                "warning: failed to register shortcut '{shortcut_name}', continuing without it: {error}"
            );
            Ok(())
        }
    }
}

fn emit_recording_error(app: &tauri::AppHandle, message: String) {
    let _ = app.emit_to(
        windows::PET_LABEL,
        "recording:status",
        audio::RecordingStatusPayload {
            recording: false,
            path: None,
            error: Some(message),
        },
    );
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            let _ = windows::show_main_panel(app);
            let (_, message) = single_instance::second_instance_notice();
            let _ = app.emit_to(
                windows::MAIN_PANEL_LABEL,
                single_instance::SECOND_INSTANCE_EVENT,
                message,
            );
        }))
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_opener::init())
        .setup(|app| {
            let app_data_dir = app
                .path()
                .app_local_data_dir()
                .map_err(|error| error.to_string())?;

            let database = db::init_db(&app_data_dir).map_err(|error| error.to_string())?;

            // Read persisted shortcut accelerators (or fall back to built-in defaults).
            let quick_accel = {
                let conn = database.conn.lock().map_err(|e| e.to_string())?;
                db::get_setting_or(&conn, "quick_capture_shortcut", "Alt+Shift+R")
                    .map_err(|e| e.to_string())?
            };
            let screenshot_accel = {
                let conn = database.conn.lock().map_err(|e| e.to_string())?;
                db::get_setting_or(&conn, "screenshot_shortcut", "Alt+Shift+S")
                    .map_err(|e| e.to_string())?
            };
            let recording_accel = {
                let conn = database.conn.lock().map_err(|e| e.to_string())?;
                db::get_setting_or(&conn, "recording_shortcut", "Alt+Shift+M")
                    .map_err(|e| e.to_string())?
            };

            app.manage(database);
            app.manage(audio::RecordingState::default());
            app.manage(ShortcutState {
                quick_capture: Mutex::new(quick_accel.clone()),
                screenshot: Mutex::new(screenshot_accel.clone()),
                recording: Mutex::new(recording_accel.clone()),
            });
            windows::ensure_window_runtime_ready().map_err(|error| error.to_string())?;

            for label in [
                windows::MAIN_PANEL_LABEL,
                windows::PET_LABEL,
                windows::TODO_OVERLAY_LABEL,
            ] {
                if windows::should_hide_instead_of_close(label) {
                    let window = app
                        .get_webview_window(label)
                        .ok_or_else(|| format!("window {label} not found during setup"))?;
                    let window_handle = window.clone();
                    window.on_window_event(move |event| {
                        if let WindowEvent::CloseRequested { api, .. } = event {
                            let _ = window_handle.hide();
                            api.prevent_close();
                        }
                    });
                }
            }

            // Quick text capture
            {
                let shortcut: Shortcut = quick_accel
                    .parse()
                    .map_err(|error| format!("failed to parse quick capture shortcut: {error}"))?;

                register_shortcut_best_effort("quick capture", || {
                    app.global_shortcut()
                        .on_shortcut(shortcut, |app, _shortcut, event| {
                            if event.state == tauri_plugin_global_shortcut::ShortcutState::Pressed {
                                let _ = windows::show_quick_input(app);
                            }
                        })
                        .map_err(|error| {
                            format!("failed to register quick capture shortcut: {error}")
                        })
                })?;
            }

            // Screenshot overlay — DISABLED: screenshot feature temporarily turned off.
            // Uncomment this block (and the screenshot_shortcut setting in SettingsPanel.tsx)
            // to restore the screenshot capture shortcut.
            // {
            //     let shortcut: Shortcut = screenshot_accel
            //         .parse()
            //         .map_err(|error| format!("failed to parse screenshot shortcut: {error}"))?;
            //
            //     register_shortcut_best_effort("screenshot capture", || {
            //         app.global_shortcut()
            //             .on_shortcut(shortcut, |app, _shortcut, event| {
            //                 if event.state == tauri_plugin_global_shortcut::ShortcutState::Pressed {
            //                     let _ =
            //                         windows::show_window(app, windows::SCREENSHOT_OVERLAY_LABEL);
            //                 }
            //             })
            //             .map_err(|error| format!("failed to register screenshot shortcut: {error}"))
            //     })?;
            // }

            // Microphone recording toggle
            {
                let shortcut: Shortcut = recording_accel
                    .parse()
                    .map_err(|error| format!("failed to parse recording shortcut: {error}"))?;

                register_shortcut_best_effort("recording toggle", || {
                    app.global_shortcut()
                        .on_shortcut(shortcut, |app, _shortcut, event| {
                            if event.state == tauri_plugin_global_shortcut::ShortcutState::Pressed {
                                let data_dir = match app.path().app_local_data_dir() {
                                    Ok(dir) => dir,
                                    Err(error) => {
                                        emit_recording_error(app, error.to_string());
                                        return;
                                    }
                                };
                                if let Err(error) = audio::toggle_recording(app, &data_dir) {
                                    emit_recording_error(app, error.to_string());
                                }
                            }
                        })
                        .map_err(|error| format!("failed to register recording shortcut: {error}"))
                })?;
            }

            // ── System tray ─────────────────────────────────────────────
            let handle = app.handle();
            let show_hide = MenuItem::with_id(
                handle,
                "show_hide",
                "显示/隐藏主面板",
                true,
                None::<&str>,
            )
            .map_err(|error| error.to_string())?;
            let toggle_pet_item =
                MenuItem::with_id(handle, "toggle_pet", "显示/隐藏桌宠", true, None::<&str>)
                    .map_err(|error| error.to_string())?;
            let toggle_todo_overlay_item = MenuItem::with_id(
                handle,
                "toggle_todo_overlay",
                "显示/隐藏待办面板",
                true,
                None::<&str>,
            )
            .map_err(|error| error.to_string())?;
            let quit = MenuItem::with_id(handle, "quit", "退出", true, None::<&str>)
                .map_err(|error| error.to_string())?;

            let menu = Menu::with_items(
                handle,
                &[
                    &show_hide as &dyn IsMenuItem<_>,
                    &toggle_pet_item as &dyn IsMenuItem<_>,
                    &toggle_todo_overlay_item as &dyn IsMenuItem<_>,
                    &quit as &dyn IsMenuItem<_>,
                ],
            )
            .map_err(|error| error.to_string())?;
            // 编译时将 icon.png 嵌入二进制，解出 RGBA 像素
            let icon = Image::from_bytes(include_bytes!("../icons/icon.png"))
                .map_err(|e| e.to_string())?;

            let _tray = tauri::tray::TrayIconBuilder::new()
                // 加入托盘图标
                .icon(icon)
                .menu(&menu)
                .tooltip("Desktop Record Pet")
                .on_menu_event(|app_handle, event| match event.id().as_ref() {
                    "show_hide" => {
                        let _ = windows::show_main_panel(app_handle);
                    }
                    "toggle_pet" => {
                        let _ = windows::toggle_pet(app_handle);
                    }
                    "toggle_todo_overlay" => {
                        let _ = windows::toggle_todo_overlay(app_handle);
                    }
                    "quit" => {
                        app_handle.exit(0);
                    }
                    _ => {}
                })
                .build(app)
                .map_err(|error| error.to_string())?;

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::create_record,
            commands::show_main_panel,
            commands::hide_window,
            commands::show_window,
            commands::import_files,
            commands::import_clipboard_image,
            commands::save_clipboard_image,
            commands::add_attachments_to_record,
            commands::capture_screenshot,
            commands::save_screenshot_record,
            // Task 7: record & task browsing
            commands::list_records,
            commands::get_record_detail,
            note_history::list_note_history,
            note_history::change_note_history,
            commands::list_knowledge_memory,
            commands::get_knowledge_memory_detail,
            commands::update_record,
            commands::delete_record,
            commands::create_task,
            commands::convert_record_to_task,
            commands::list_tasks,
            commands::update_task_status,
            commands::update_task_priority,
            commands::update_task_due_at,
            commands::update_task_repeat_rule,
            commands::remove_task,
            commands::list_unfinished_tasks,
            commands::list_pet_chat_sessions,
            commands::count_pet_chat_sessions,
            commands::update_pet_chat_session_title,
            commands::generate_pet_chat_title,
            commands::delete_pet_chat_session,
            commands::get_latest_pet_chat_session,
            commands::list_pet_chat_messages,
            commands::reorder_tasks,
            commands::reorder_records,
            // Folder category commands
            commands::list_folders,
            commands::create_folder,
            commands::rename_folder,
            commands::delete_folder,
            commands::move_task_to_folder,
            commands::reorder_folders,
            commands::list_note_folders,
            commands::create_note_folder,
            commands::rename_note_folder,
            commands::move_note_folder,
            commands::delete_note_folder,
            commands::reorder_note_folders,
            commands::move_note_to_folder,
            // Tag commands
            commands::create_tag,
            commands::list_tags,
            commands::update_tag,
            commands::delete_tag,
            commands::set_record_tags,
            commands::list_record_tags,
            // Task 9: pet window & tray
            commands::get_pet_position,
            commands::set_pet_position,
            commands::toggle_pet_window,
            // Task 10: settings & AI enhancement
            commands::get_all_settings,
            commands::update_setting,
            commands::list_ai_profiles,
            commands::create_ai_profile,
            commands::update_ai_profile,
            commands::delete_ai_profile,
            commands::set_ai_profile_api_key,
            commands::clear_ai_profile_api_key,
            commands::reset_settings,
            commands::get_ai_api_key_status,
            commands::set_ai_api_key,
            commands::clear_ai_api_key,
            commands::create_ai_result,
            commands::run_ai_task,
            commands::trigger_ai_analysis,
            commands::request_ai_enhancement,
            // Editable global shortcuts
            commands::set_shortcut,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

#[cfg(test)]
mod tests {
    use super::register_shortcut_best_effort;
    use super::single_instance::second_instance_notice;

    #[test]
    fn second_instance_notice_explains_that_the_app_is_already_running() {
        let (title, message) = second_instance_notice();

        assert_eq!(title, "Desktop Record Pet");
        assert!(message.contains("已经在运行"));
        assert!(message.contains("主窗口"));
    }

    #[test]
    fn shortcut_registration_failure_is_non_fatal() {
        let result = register_shortcut_best_effort("quick capture", || {
            Err("HotKey already registered".to_string())
        });

        assert!(result.is_ok());
    }

    #[test]
    fn shortcut_registration_success_stays_successful() {
        let result = register_shortcut_best_effort("quick capture", || Ok(()));

        assert!(result.is_ok());
    }
}
