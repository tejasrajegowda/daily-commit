//! The record's private files on the PC (`src/record/files.ts`: the locked copy made at every lock, the change log's
//! month files, and the copies kept for 7 days before a "replace everything" or an upgrade), as the phone's `ShellFiles`
//! keeps them. They lie in one folder of the app's own local data. The page names a file only by one of the shapes the
//! record uses, so nothing it says reaches any other file. All of them are locked by the record's own key.

use std::fs::{self, File};
use std::io::{self, ErrorKind, Write};
use std::path::{Path, PathBuf};

/// What a refusal says, and nothing more: never a path.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Fail {
    /// not one of the record's names
    Path,
    /// the disk is full
    Full,
    Io,
}

impl Fail {
    pub fn id(self) -> &'static str {
        match self {
            Fail::Path => "path",
            Fail::Full => "full",
            Fail::Io => "io",
        }
    }
}

impl From<io::Error> for Fail {
    fn from(e: io::Error) -> Self {
        match e.kind() {
            ErrorKind::StorageFull | ErrorKind::QuotaExceeded => Fail::Full,
            _ => Fail::Io,
        }
    }
}

/// The folders whose files the record lists.
const LISTED: [&str; 5] = ["backup/older", "backup/log", "safety", "preupgrade", "log-replaced"];
/// The files on their way to their place, each made whole before it is moved there.
const ON_THE_WAY: [&str; 6] = ["snapshot.dcbak", "older.dcbak", "month.dclog", "safety.dcbak", "safety.dcraw", "preupgrade.json.gz"];
/// The end of a file that is still being written.
const PART: &str = ".part";

/// `2026-12-22`, `2026-12`: digits, with a dash after the fourth and the seventh.
fn dashed(text: &str, len: usize) -> bool {
    text.len() == len && text.bytes().enumerate().all(|(i, b)| if i == 4 || i == 7 { b == b'-' } else { b.is_ascii_digit() })
}

/// A month's name: `2026-12.dclog`, or a later part of it, `2026-12.3.dclog`.
fn month_file(name: &str) -> bool {
    name.strip_suffix(".dclog").is_some_and(|n| match n.split_once('.') {
        None => dashed(n, 7),
        Some((month, part)) => dashed(month, 7) && !part.is_empty() && part.len() <= 9 && part.bytes().all(|b| b.is_ascii_digit()),
    })
}

/// A copy named by when it was made: 13 digits, a dot, and what it is a copy of.
fn dated(name: &str, is: impl Fn(&str) -> bool) -> bool {
    name.split_once('.').is_some_and(|(at, rest)| at.len() == 13 && at.bytes().all(|b| b.is_ascii_digit()) && is(rest))
}

/// Whether this is one of the record's own files.
fn known(path: &str) -> bool {
    match path.split('/').collect::<Vec<_>>()[..] {
        ["backup", "latest.dcbak"] => true,
        ["backup", "older", name] => name.strip_suffix(".dcbak").is_some_and(|day| dashed(day, 10)),
        ["backup", "log", name] => month_file(name),
        ["safety", name] => dated(name, |rest| rest == "dcbak" || rest == "dcraw"),
        ["preupgrade", name] => dated(name, |rest| rest == "json.gz"),
        ["log-replaced", name] => dated(name, month_file),
        ["tmp", name] => ON_THE_WAY.contains(&name),
        _ => false,
    }
}

/// The files under one folder.
pub struct Files {
    root: PathBuf,
}

impl Files {
    pub fn new(root: PathBuf) -> Self {
        Files { root }
    }

    fn place(&self, path: &str) -> Result<PathBuf, Fail> {
        if known(path) { Ok(self.root.join(path)) } else { Err(Fail::Path) }
    }

    /// The file's own folder, made if it isn't there; never one that leads out of the root by a link.
    fn folder_of<'a>(&self, file: &'a Path) -> Result<&'a Path, Fail> {
        let folder = file.parent().ok_or(Fail::Path)?;
        fs::create_dir_all(folder)?;
        if fs::canonicalize(folder)?.starts_with(fs::canonicalize(&self.root)?) { Ok(folder) } else { Err(Fail::Path) }
    }

    /// Writes the whole file, replacing any at that path: beside it first, on the disk itself, then moved over it, so a
    /// power cut leaves the old one or the new one.
    pub fn write(&self, path: &str, bytes: &[u8]) -> Result<(), Fail> {
        let file = self.place(path)?;
        self.folder_of(&file)?;
        let mut part = file.clone().into_os_string();
        part.push(PART);
        let mut out = File::create(&part)?;
        out.write_all(bytes)?;
        out.sync_all()?;
        drop(out);
        Ok(fs::rename(&part, &file)?)
    }

    /// The whole file, or none if there is none.
    pub fn read(&self, path: &str) -> Result<Option<Vec<u8>>, Fail> {
        match fs::read(self.place(path)?) {
            Ok(bytes) => Ok(Some(bytes)),
            Err(e) if e.kind() == ErrorKind::NotFound => Ok(None),
            Err(e) => Err(e.into()),
        }
    }

    /// Moves a file in one step, replacing any at `to`; one that isn't there is a failure.
    pub fn rename(&self, from: &str, to: &str) -> Result<(), Fail> {
        let (from, to) = (self.place(from)?, self.place(to)?);
        self.folder_of(&to)?;
        Ok(fs::rename(from, to)?)
    }

    /// The names of the record's files directly inside a folder, in order; none if there is no such folder.
    pub fn list(&self, folder: &str) -> Result<Vec<String>, Fail> {
        if !LISTED.contains(&folder) {
            return Err(Fail::Path);
        }
        let all = match fs::read_dir(self.root.join(folder)) {
            Ok(all) => all,
            Err(e) if e.kind() == ErrorKind::NotFound => return Ok(Vec::new()),
            Err(e) => return Err(e.into()),
        };
        let mut names = Vec::new();
        for entry in all {
            let entry = entry?;
            if let Ok(name) = entry.file_name().into_string()
                && known(&format!("{folder}/{name}"))
                && entry.file_type()?.is_file()
            {
                names.push(name);
            }
        }
        names.sort();
        Ok(names)
    }

    /// Deletes a file; one that isn't there is nothing to do.
    pub fn remove(&self, path: &str) -> Result<(), Fail> {
        match fs::remove_file(self.place(path)?) {
            Err(e) if e.kind() != ErrorKind::NotFound => Err(e.into()),
            _ => Ok(()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn files(name: &str) -> Files {
        Files::new(std::env::temp_dir().join("dc-desktop-files").join(format!("{}-{name}", std::process::id())))
    }

    /// Every shape the record writes.
    const RECORDS: [&str; 13] = [
        "backup/latest.dcbak",
        "backup/older/2026-12-22.dcbak",
        "backup/log/2026-12.dclog",
        "backup/log/2026-12.14.dclog",
        "safety/1790000000000.dcbak",
        "safety/1790000000000.dcraw",
        "preupgrade/0000000000001.json.gz",
        "log-replaced/1790000000000.2026-12.dclog",
        "log-replaced/1790000000000.2026-12.2.dclog",
        "tmp/snapshot.dcbak",
        "tmp/older.dcbak",
        "tmp/month.dclog",
        "tmp/preupgrade.json.gz",
    ];

    #[test]
    fn every_file_of_the_record_is_kept_and_read_back_after_a_restart() {
        let f = files("kept");
        for (i, path) in RECORDS.iter().enumerate() {
            f.write(path, &[i as u8, 0, 255]).unwrap();
        }
        let again = Files::new(f.root.clone());
        for (i, path) in RECORDS.iter().enumerate() {
            assert_eq!(again.read(path), Ok(Some(vec![i as u8, 0, 255])), "{path}");
        }
        assert_eq!(again.list("backup/log"), Ok(vec!["2026-12.14.dclog".to_owned(), "2026-12.dclog".to_owned()]));
        assert_eq!(again.list("safety"), Ok(vec!["1790000000000.dcbak".to_owned(), "1790000000000.dcraw".to_owned()]));
    }

    #[test]
    fn nothing_else_is_ever_reached() {
        let f = files("else");
        f.write("backup/latest.dcbak", b"CANARY-TEST").unwrap();
        for path in [
            "",
            "/",
            "backup",
            "backup/",
            "backup/latest.dcbak/",
            "/backup/latest.dcbak",
            "backup//latest.dcbak",
            "backup/../backup/latest.dcbak",
            "backup/./latest.dcbak",
            "backup\\latest.dcbak",
            "BACKUP/latest.dcbak",
            "backup/latest.dcbak.part",
            "backup/latest.dcbak:hidden",
            "backup/latest.dcbak.",
            "backup/latest.dcbak ",
            "backup/older/2026-12-2x.dcbak",
            "backup/older/2026-12-22.dclog",
            "backup/older/2026/12/22.dcbak",
            "backup/log/2026-12..dclog",
            "backup/log/2026-12.x.dclog",
            "safety/179000000000.dcbak",
            "safety/1790000000000.exe",
            "safety/1790000000000.dcbak.part",
            "preupgrade/1790000000000.dcbak",
            "log-replaced/1790000000000.dcbak",
            "log-replaced/1790000000000.2026-12.dclog:x",
            "tmp/other.dcbak",
            "tmp/nul",
            "C:/Windows/win.ini",
            "../device-copies.json",
            "device-copies.json",
            "app.lock",
        ] {
            assert_eq!(f.read(path), Err(Fail::Path), "{path}");
            assert_eq!(f.write(path, b"x"), Err(Fail::Path), "{path}");
            assert_eq!(f.remove(path), Err(Fail::Path), "{path}");
            assert_eq!(f.rename("backup/latest.dcbak", path), Err(Fail::Path), "{path}");
            assert_eq!(f.rename(path, "tmp/older.dcbak"), Err(Fail::Path), "{path}");
        }
        for folder in ["", "backup", "tmp", "backup/log/", "backup/../safety", ".", "..", "C:/"] {
            assert_eq!(f.list(folder), Err(Fail::Path), "{folder}");
        }
        assert_eq!(f.read("backup/latest.dcbak"), Ok(Some(b"CANARY-TEST".to_vec())));
    }

    #[test]
    fn a_move_replaces_what_is_there_and_a_missing_file_cannot_be_moved() {
        let f = files("move");
        f.write("backup/latest.dcbak", b"old").unwrap();
        f.write("tmp/snapshot.dcbak", b"new").unwrap();
        f.rename("tmp/snapshot.dcbak", "backup/latest.dcbak").unwrap();
        assert_eq!(f.read("backup/latest.dcbak"), Ok(Some(b"new".to_vec())));
        assert_eq!(f.read("tmp/snapshot.dcbak"), Ok(None));
        assert_eq!(f.rename("tmp/snapshot.dcbak", "backup/latest.dcbak"), Err(Fail::Io));
        assert_eq!(f.read("backup/latest.dcbak"), Ok(Some(b"new".to_vec())), "a failed move leaves the old one");
    }

    #[test]
    fn a_write_cut_short_leaves_the_old_file_and_is_never_listed() {
        let f = files("short");
        f.write("backup/older/2026-12-21.dcbak", b"whole").unwrap();
        fs::write(f.root.join("backup/older/2026-12-21.dcbak.part"), b"ha").unwrap();
        fs::write(f.root.join("backup/older/2026-12-22.dcbak.part"), b"ha").unwrap();
        fs::write(f.root.join("backup/older/notes.txt"), b"not the record's").unwrap();
        fs::create_dir_all(f.root.join("backup/older/2026-12-20.dcbak")).unwrap();
        assert_eq!(f.list("backup/older"), Ok(vec!["2026-12-21.dcbak".to_owned()]));
        assert_eq!(f.read("backup/older/2026-12-21.dcbak"), Ok(Some(b"whole".to_vec())));
        f.write("backup/older/2026-12-22.dcbak", b"whole too").unwrap();
        assert!(!f.root.join("backup/older/2026-12-22.dcbak.part").exists());
    }

    #[test]
    fn what_is_not_there_is_empty_and_nothing_to_remove() {
        let f = files("empty");
        assert_eq!(f.read("backup/latest.dcbak"), Ok(None));
        assert_eq!(f.list("safety"), Ok(vec![]));
        assert_eq!(f.remove("safety/1790000000000.dcbak"), Ok(()));
        f.write("safety/1790000000000.dcbak", b"x").unwrap();
        assert_eq!(f.remove("safety/1790000000000.dcbak"), Ok(()));
        assert_eq!(f.list("safety"), Ok(vec![]));
    }

    #[test]
    fn a_folder_that_leads_elsewhere_is_never_written_into() {
        let f = files("link");
        let elsewhere = f.root.with_extension("elsewhere");
        fs::create_dir_all(&elsewhere).unwrap();
        fs::create_dir_all(&f.root).unwrap();
        // a junction needs no rights, a symbolic link does
        let made = std::process::Command::new("cmd").args(["/c", "mklink", "/J"]).arg(f.root.join("safety")).arg(&elsewhere).output().unwrap();
        assert!(made.status.success());
        assert_eq!(f.write("safety/1790000000000.dcbak", b"x"), Err(Fail::Path));
        assert_eq!(fs::read_dir(&elsewhere).unwrap().count(), 0);
    }

    #[test]
    fn a_full_disk_is_told_apart() {
        for kind in [ErrorKind::StorageFull, ErrorKind::QuotaExceeded] {
            assert_eq!(Fail::from(io::Error::from(kind)).id(), "full");
        }
        // Windows' own two numbers for it
        for code in [112, 39] {
            assert_eq!(Fail::from(io::Error::from_raw_os_error(code)), Fail::Full, "{code}");
        }
        assert_eq!(Fail::from(io::Error::from(ErrorKind::PermissionDenied)).id(), "io");
        assert_eq!(Fail::Path.id(), "path");
    }
}
