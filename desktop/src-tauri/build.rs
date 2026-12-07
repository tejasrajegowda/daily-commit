// Every command the app handles is declared here: Tauri checks a declared command against the capability
// file, and lets an undeclared one through. The release check refuses a handled command missing from this list.
const COMMANDS: &[&str] = &["vault_status", "vault_enrol", "vault_unwrap", "vault_verify_code", "vault_remove"];

fn main() {
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(tauri_build::AppManifest::new().commands(COMMANDS)))
        .expect("the Tauri build script failed");
}
