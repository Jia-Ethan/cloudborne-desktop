mod accounts;
mod agent;
mod api;
mod backups;
mod commands;
mod desktop_auth;
mod error;
mod exports;
mod fsx;
mod install;
mod lang;
mod mcp;
mod window;
mod workbench;
mod session;
mod state;
mod station;
mod proxy;
mod tools;
mod update;

pub fn run() {
    let session = session::Session::new().expect("failed to start session");
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .manage(session)
        .manage(agent::SharedRuns::default())
        .manage(agent::memory_jobs::SharedMemoryJobs::default())
        .manage(update::SharedUpdater::default())
        .manage(desktop_auth::SharedDesktopAuth::default())
        .setup(|app| {
            let config = app.config().app.windows.first().cloned().expect("main window config");
            window::style(tauri::WebviewWindowBuilder::from_config(app.handle(), &config)?).build()?;
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            update::update_check,
            update::update_download,
            update::update_install,
            update::update_prepare_relaunch,
            update::update_abort_relaunch,
            commands::network_config_get,
            commands::network_config_set,
            commands::station_get,
            commands::station_switch,
            commands::login,
            commands::login_2fa,
            commands::auth_capabilities,
            commands::public_settings,
            commands::passkey_login_start,
            commands::passkey_login_cancel,
            commands::logout,
            commands::me,
            commands::accounts_list,
            commands::account_switch,
            commands::account_add_begin,
            commands::account_remove,
            commands::agent_tokens_list,
            commands::agent_token_create,
            commands::agent_token_update,
            commands::agent_token_revoke,
            commands::agent_token_audit_logs,
            commands::mcp_tools_status,
            commands::mcp_connect_tool,
            commands::mcp_disconnect_tool,
            commands::tools_status,
            commands::tool_backups_info,
            commands::tool_backups_prune,
            commands::groups_for,
            commands::connect_tool,
            commands::disconnect_tool,
            commands::install_tool,
            commands::rates,
            commands::usage,
            commands::usage_keys,
            commands::keys_list,
            commands::key_groups,
            commands::key_create,
            commands::omni_key_create,
            commands::key_update,
            commands::key_delete,
            commands::key_models,
            commands::open_ccswitch,
            commands::service_status,
            commands::service_status_v2,
            commands::membership_info,
            commands::membership_update_identity,
            commands::membership_update_overdraft,
            commands::payment_checkout_info,
            commands::payment_create_order,
            commands::payment_order_get,
            commands::payment_order_verify,
            commands::payment_order_resume,
            commands::payment_order_cancel,
            commands::payment_orders_list,
            commands::payment_refund_request,
            commands::payment_refund_eligible_providers,
            commands::usage_export_csv,
            commands::usage_monthly_statement,
            commands::usage_monthly_statement_export,
            commands::open_exported_file,
            commands::usage_errors,
            commands::usage_error_detail,
            commands::profile_update,
            commands::password_change,
            commands::notify_email_send_code,
            commands::notify_email_verify,
            commands::notify_email_toggle,
            commands::notify_email_remove,
            commands::alert_webhooks_list,
            commands::alert_webhook_create,
            commands::alert_webhook_update,
            commands::alert_webhook_delete,
            commands::alert_webhook_test,
            commands::alert_settings_update,
            commands::model_plaza,
            commands::partner_overview,
            commands::partner_commission_summary,
            commands::partner_commission_settlements,
            commands::partner_showcase,
            commands::totp_step_up,
            commands::lottery_status,
            commands::lottery_open,
            commands::lottery_buy,
            commands::redeem,
            commands::redeem_history,
            commands::gift_cards_mine,
            commands::gift_card_claim,
            commands::gift_card_update,
            commands::gift_card_rotate_share,
            commands::token_packs,
            commands::transfer,
            commands::invites,
            commands::invite_create,
            commands::invite_revoke,
            commands::announcements,
            commands::announcement_read,
            commands::admin_overview,
            commands::admin_users,
            commands::admin_user,
            commands::admin_usage,
            commands::admin_user_concurrency,
            commands::admin_user_balance,
            commands::admin_user_status,
            commands::admin_user_groups,
            commands::admin_user_inviter,
            commands::admin_user_set_inviter,
            commands::admin_lottery_settings,
            commands::admin_groups,
            commands::admin_lottery_save,
            commands::admin_lottery_defaults,
            commands::admin_lottery_summary,
            commands::admin_lottery_draws,
            commands::relay_origin,
            commands::set_language,
            commands::workbench_pick_folder,
            commands::workbench_git_status,
            commands::workbench_git_stage,
            commands::workbench_git_unstage,
            commands::workbench_git_discard,
            commands::workbench_git_commit,
            commands::workbench_create_worktree,
            commands::workbench_remove_worktree,
            commands::workbench_list_files,
            commands::workbench_read_file,
            commands::workbench_write_file,
            commands::workbench_exec,
            commands::workbench_exec_streaming,
            commands::workbench_search_files,
            commands::agent_harnesses,
            commands::agent_models,
            commands::agent_list_custom_keys,
            commands::agent_save_custom_key,
            commands::agent_delete_custom_key,
            commands::agent_sessions,
            commands::agent_session,
            commands::agent_search,
            commands::agent_update_session,
            commands::agent_list_skills,
            commands::agent_memory_get,
            commands::agent_memory_save,
            commands::agent_memory_settings_set,
            commands::agent_memory_rollback,
            commands::agent_memory_bootstrap_probe,
            commands::agent_memory_bootstrap_commit,
            commands::agent_memory_refresh,
            commands::agent_compact_session,
            commands::agent_set_workdir,
            commands::agent_truncate_turns,
            commands::agent_fork_session,
            commands::agent_merge_worktree,
            commands::agent_remove_worktree,
            commands::agent_delete_session,
            commands::agent_send,
            commands::agent_steer,
            commands::agent_cancel_steer,
            commands::agent_stop,
            commands::agent_answer,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

#[doc(hidden)]
pub fn roundtrip_for_dev(connect_only: bool) {
    let home = tools::home_dir();
    let conn = tools::Connection {
        origin: "https://relay.example".into(),
        api_key: "sk-sandbox".into(),
        models: vec!["glm-5.3".into(), "grok-4.7".into()],
        platform: "openai".into(),
    };
    for t in tools::ToolId::ALL {
        let r = tools::connect(t, &home, &conn).map(|_| ());
        println!("{:?} connect: {:?} connected={:?}", t, r, tools::is_connected(t, &home));
        if !connect_only {
            let r = tools::disconnect(t, &home).map(|_| ());
            println!("{:?} disconnect: {:?} connected={:?}", t, r, tools::is_connected(t, &home));
        }
    }
}
