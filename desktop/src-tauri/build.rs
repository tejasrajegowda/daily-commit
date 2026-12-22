// Every command the app handles is declared here: Tauri checks a declared command against the capability
// file, and lets an undeclared one through. The release check refuses a handled command missing from this list.
const COMMANDS: &[&str] = &[
    "vault_status", "vault_enrol", "vault_unwrap", "vault_verify_code", "vault_remove", "drive_status", "drive_unlock", "drive_lock", "drive_authorize",
    "drive_sign_in", "drive_list", "drive_generate_ids", "drive_create", "drive_update", "drive_read", "drive_remove", "drive_forget", "lock_ready", "lock_done",
    "files_write", "files_read", "files_rename", "files_list", "files_remove", "clipboard_copy",
];

fn main() {
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(tauri_build::AppManifest::new().commands(COMMANDS)))
        .expect("the Tauri build script failed");
}
