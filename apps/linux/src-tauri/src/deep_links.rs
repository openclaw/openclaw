//! External links carry package identity only, never Gateway or install authority.
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
#[cfg(target_os = "linux")]
use gtk::glib::{self, KeyFile, KeyFileFlags};
#[cfg(target_os = "linux")]
use std::{
    ffi::OsStr,
    path::{Path, PathBuf},
    process::Command,
    time::Instant,
};
use tauri::Url;

#[cfg(target_os = "linux")]
fn desktop_exec(path: &Path) -> Option<String> {
    let value = path.to_str()?;
    if !path.is_absolute() || value.contains(['%', '\n', '\r']) {
        return None;
    }
    // Generic xdg-open treats optional quotes as part of the program name.
    // For other paths, quote for Exec before KeyFile escapes the string.
    if value
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b"/._+-".contains(&b))
    {
        return Some(format!("{value} %u"));
    }
    let mut exec = String::from("\"");
    for c in value.chars() {
        if matches!(c, '"' | '\\' | '$' | '`') {
            exec.push('\\');
        }
        exec.push(c);
    }
    exec.push_str("\" %u");
    Some(exec)
}

#[cfg(target_os = "linux")]
fn desktop_path(command: &str) -> Option<PathBuf> {
    // Accept just Tauri's quoted command or our own round trip. A desktop
    // ID can survive a user edit, including a change of program or flags.
    let path = PathBuf::from(glib::shell_parse_argv(command).ok()?.into_iter().next()?);
    if command != desktop_exec(&path)? && command != format!("\"{}\" %u", path.to_str()?) {
        return None;
    }
    Some(path)
}

#[cfg(target_os = "linux")]
fn matches_record(command: &str, path: &Path, saved: &str) -> bool {
    // Tauri always quotes the path. A rollback in place can requote Exec
    // without changing the selected program or its saved release.
    command == saved || desktop_exec(path).as_deref() == Some(saved)
}

#[cfg(target_os = "linux")]
fn generated_target(
    command: &str,
    registered: Option<&str>,
    binary: &OsStr,
    product: &str,
    target: &Path,
) -> Option<PathBuf> {
    let path = desktop_path(command)?;
    // An exact record survives a rename, even when the old name was
    // arbitrary. A changed command must qualify as a legacy launcher too.
    if registered.is_some_and(|saved| matches_record(command, &path, saved)) {
        return Some(path);
    }
    // Tauri wrote no record and always quoted the program.
    let name = path.file_name()?;
    (command.starts_with('"')
        && (name == binary
            || product_image(&path, product)
            || Some(name) == target.file_name()
            || release_filename(&path, product).is_some()))
    .then_some(path)
}

#[cfg(target_os = "linux")]
fn product_image(path: &Path, product: &str) -> bool {
    path.file_name()
        .and_then(OsStr::to_str)
        .is_some_and(|name| name.strip_suffix(".AppImage").unwrap_or(name) == product)
}

#[cfg(target_os = "linux")]
fn release_filename<'a>(path: &'a Path, product: &str) -> Option<&'a str> {
    let version = path
        .file_name()?
        .to_str()?
        .strip_suffix(".AppImage")?
        .strip_prefix(product)?
        .strip_prefix(['-', '_'])?;
    // Tauri uses product_version_arch locally, including aarch64 on ARM.
    // The unmodified package version identifies a bundle but has no date.
    let version = [
        "_amd64", "_aarch64", "_i386", "_armhf", "_arm64", "-amd64", "-arm64",
    ]
    .iter()
    .find_map(|arch| version.strip_suffix(arch))
    .unwrap_or(version);
    if version == env!("CARGO_PKG_VERSION") {
        return Some(version);
    }
    crate::updater::calendar_release_key(version)?;
    Some(version)
}

#[cfg(target_os = "linux")]
const IMAGE_VERSION: &str = "X-AppImage-Version";

#[cfg(target_os = "linux")]
const REGISTERED_EXEC: &str = "X-OpenClaw-Exec";

#[cfg(target_os = "linux")]
const WITHDRAWN: &str = "X-OpenClaw-Removed";

#[cfg(target_os = "linux")]
const PACKAGED_EXECUTABLE: &str = concat!("/usr/bin/", env!("CARGO_BIN_NAME"));

#[cfg(target_os = "linux")]
fn exec_is_last(entry: &KeyFile) -> bool {
    // Tauri appends Exec. Our later withdrawal marker must not hide
    // that order while a per-desktop choice still needs command repair.
    entry.keys("Desktop Entry").is_ok_and(|keys| {
        keys.iter()
            .rev()
            .find(|key| key.as_str() != WITHDRAWN)
            .is_some_and(|key| key.as_str() == "Exec")
    })
}

#[cfg(target_os = "linux")]
fn can_replace_version(saved: &str, running: &str, live: bool) -> bool {
    use crate::updater::calendar_release_key;

    // Moving a local build needs an exact match. Switching between live
    // copies always needs a verifiable upgrade.
    (!live && saved == running)
        || calendar_release_key(saved)
            .zip(calendar_release_key(running))
            .is_some_and(|(old, current)| old < current)
}

#[cfg(target_os = "linux")]
fn can_replace_legacy_command(
    path: &Path,
    product: &str,
    running: Option<&str>,
    live: bool,
) -> bool {
    use crate::updater::calendar_release_key;

    if let Some(named) = release_filename(path, product) {
        return running.map_or(!live, |version| can_replace_version(named, version, live));
    }
    if product_image(path, product) {
        // Tauri can append an undated command after our saved version.
        // Restoring the original still needs the version checks below.
        return !live || running.and_then(calendar_release_key).is_some();
    }
    // The package installs here. A missing user wrapper with the same
    // basename elsewhere must retain its command until it returns.
    !live && path == Path::new(PACKAGED_EXECUTABLE)
}

#[cfg(target_os = "linux")]
fn can_repair_target(
    entry: &KeyFile,
    previous: &Path,
    target: &Path,
    product: &str,
    mime: &str,
    image_version: Option<&str>,
) -> bool {
    use std::os::unix::fs::MetadataExt;

    #[derive(PartialEq, Eq)]
    enum PreviousTarget {
        SameFile,
        Missing,
        DisabledImage,
        RunnableImage,
    }

    // The same desktop ID is used by both distributions. A portable image
    // on an unmounted drive remains a separate installation from the DEB.
    let recorded = entry.value("Desktop Entry", IMAGE_VERSION).ok();
    let classify = |path: &Path| {
        // A symlink can switch releases independently, even when it
        // currently points to this binary or its target is offline.
        if path
            .ancestors()
            .take_while(|p| !target.starts_with(p))
            .any(Path::is_symlink)
        {
            return None;
        }
        match std::fs::symlink_metadata(path) {
            Ok(old) => {
                if std::fs::metadata(target)
                    .is_ok_and(|new| (old.dev(), old.ino()) == (new.dev(), new.ino()))
                {
                    return Some(PreviousTarget::SameFile);
                }
                if !is_release_image(path) {
                    return None;
                }
                Some(if glib::find_program_in_path(path).is_some() {
                    PreviousTarget::RunnableImage
                } else {
                    PreviousTarget::DisabledImage
                })
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                Some(PreviousTarget::Missing)
            }
            Err(_) => None,
        }
    };
    let mut saved_path = None;
    // Only portable registrations store a version. Once we have a command
    // record, an offline native binary and a renamed image are distinct.
    let original = entry.string("Desktop Entry", REGISTERED_EXEC).ok();
    // Removing the type opts out even if the command still matches. Tauri
    // omits the delimiter on creation and preserves ours when appending
    // Exec. Never redirect additional types along with this scheme.
    let matching_type = entry.value("Desktop Entry", "MimeType").is_ok_and(|value| {
        if value.is_empty() {
            // A desktop default can follow a moved command while the
            // association stays out of other desktops' indexes.
            entry
                .value("Desktop Entry", WITHDRAWN)
                .is_ok_and(|id| id.as_str() == mime)
        } else {
            // A desktop-specific adoption leaves Tauri's bare value intact.
            value.as_str() == mime || (original.is_some() && value.strip_suffix(';') == Some(mime))
        }
    });
    if !matching_type || !matches!(entry.boolean("Desktop Entry", "Terminal"), Ok(false)) {
        return false;
    }
    if let Some(original) = original.as_deref() {
        if recorded.is_some() != image_version.is_some() {
            return false;
        }
        let Ok(command) = entry.string("Desktop Entry", "Exec") else {
            return false;
        };
        if !matches_record(&command, previous, original) {
            // Released Tauri appends Exec after our records. Check both
            // the command it wrote and the original installation.
            if command.as_str() != format!("\"{}\" %u", previous.display()) || !exec_is_last(entry)
            {
                return false;
            }
            let Some(state) = classify(previous) else {
                return false;
            };
            let live = state == PreviousTarget::RunnableImage;
            if !can_replace_legacy_command(previous, product, image_version, live) {
                return false;
            }
            let Some(path) = desktop_path(original) else {
                return false;
            };
            saved_path = Some(path);
        }
    }
    let previous = saved_path.as_deref().unwrap_or(previous);
    let Some(state) = classify(previous) else {
        return false;
    };
    let image = recorded.is_some() || previous.extension() == Some(OsStr::new("AppImage"));
    let same_name = previous.file_name() == target.file_name();
    let Some(running) = image_version else {
        // A disconnected wrapper can have the native binary's exact name.
        // Adopt an unrecorded command in place before following a move.
        return same_name
            && !image
            && match state {
                PreviousTarget::SameFile => true,
                PreviousTarget::Missing => {
                    original.is_some() || previous == Path::new(PACKAGED_EXECUTABLE)
                }
                _ => false,
            };
    };
    // The package path identifies the native install even after removal.
    // A portable image can have the same basename.
    if recorded.is_none() && previous == Path::new(PACKAGED_EXECUTABLE) {
        return false;
    }
    // A wrapper on a disconnected drive can use even the exact release
    // filename. Adopt an unrecorded image in place before following a move.
    if state == PreviousTarget::Missing && original.is_none() && previous != target {
        return false;
    }
    // Tauri also registered images renamed to the product name alone.
    if !image && !same_name && previous.file_name() != Some(OsStr::new(product)) {
        return false;
    }
    // In-place updates can leave an old version in the filename. Compare
    // both sources even if the old path is absent. A move can keep the
    // same release, but switching between live copies requires an upgrade.
    let named = release_filename(previous, product);
    if recorded.is_some() || named.is_some() {
        // The updater can replace a local build in place without renaming
        // it. Trust the running release at the selected path. After a move
        // only a saved calendar version can supersede that local filename.
        let saved_release = original.is_some()
            && recorded
                .as_deref()
                .and_then(crate::updater::calendar_release_key)
                .is_some();
        let updated_local = (previous == target || saved_release)
            && crate::updater::calendar_release_key(running).is_some();
        let live = state == PreviousTarget::RunnableImage;
        return named.into_iter().chain(recorded.as_deref()).all(|version| {
            (updated_local && version == env!("CARGO_PKG_VERSION"))
                || can_replace_version(version, running, live)
        });
    }
    match state {
        PreviousTarget::SameFile => previous == target || product_image(previous, product),
        PreviousTarget::Missing => previous == target,
        PreviousTarget::DisabledImage => product_image(previous, product),
        // The product name alone cannot establish a forward upgrade.
        PreviousTarget::RunnableImage => false,
    }
}

#[cfg(target_os = "linux")]
fn custom_launch(entry: &KeyFile) -> Result<bool, glib::Error> {
    // Neither OpenClaw nor the Tauri registrar adds launch conditions.
    // Keep them with their original command, even if it is offline.
    Ok(
        entry.string("Desktop Entry", "Type")?.as_str() != "Application"
            || entry.boolean("Desktop Entry", "Hidden").unwrap_or(false)
            || entry.boolean("Desktop Entry", "Terminal").unwrap_or(false)
            || entry.keys("Desktop Entry")?.iter().any(|key| {
                matches!(
                    key.as_str(),
                    "TryExec" | "Path" | "DBusActivatable" | "Actions" | "OnlyShowIn" | "NotShowIn"
                )
            }),
    )
}

#[cfg(target_os = "linux")]
fn is_release_image(path: &Path) -> bool {
    use std::{io::Read, os::unix::fs::OpenOptionsExt};

    // Both versions can be installed during an upgrade. Check the Type 2
    // AppImage header to distinguish a release from a same-named script.
    if !path.is_file() {
        return false;
    }
    let mut header = [0; 11];
    std::fs::File::options()
        .read(true)
        .custom_flags(libc::O_NONBLOCK | libc::O_NOCTTY | libc::O_NOFOLLOW)
        .open(path)
        .is_ok_and(|mut file| {
            file.read_exact(&mut header).is_ok()
                && header.starts_with(b"\x7fELF")
                && header.ends_with(b"AI\x02")
        })
}

#[cfg(target_os = "linux")]
fn has_other_entry(dir: &Path, id: &str, candidate: Option<&Path>) -> std::io::Result<bool> {
    let file = dir.join(id);
    if Some(file.as_path()) != candidate && (file.is_symlink() || file.try_exists()?) {
        return Ok(true);
    }
    // A hyphen in an XDG desktop ID can be a path separator. Check only
    // matching prefixes, including offline entries GIO cannot launch.
    for (index, _) in id.match_indices('-') {
        let prefix = &id[..index];
        if matches!(prefix, "" | "." | "..") {
            continue;
        }
        let subdir = dir.join(prefix);
        if subdir.is_dir() && has_other_entry(&subdir, &id[index + 1..], candidate)? {
            return Ok(true);
        }
    }
    Ok(false)
}

#[cfg(target_os = "linux")]
enum Registration {
    Keep,
    IndexPackage,
    RepairCommand {
        named_backup: bool,
    },
    Offer {
        user_defaults: bool,
        protect_backup: bool,
    },
    Removed {
        selected: bool,
    },
    Selected {
        desktop_only: bool,
        shared_fallback: bool,
        promote_quoted: bool,
    },
    Repair,
    BehindBackup,
    RecoverXdg,
}

#[cfg(target_os = "linux")]
const DEFAULTS: &str = "Default Applications";

#[cfg(target_os = "linux")]
fn application_directories() -> impl Iterator<Item = PathBuf> {
    std::iter::once(glib::user_data_dir())
        .chain(glib::system_data_dirs())
        .map(|dir| dir.join("applications"))
}

#[cfg(target_os = "linux")]
fn mime_directories() -> impl Iterator<Item = (PathBuf, Option<&'static str>)> {
    let configs = std::iter::once(glib::user_config_dir())
        .chain(glib::system_config_dirs())
        .map(|dir| (dir, None));
    // GIO still uses applications/defaults.list on upgraded desktops.
    let data = application_directories().map(|dir| (dir, Some("defaults.list")));
    configs.chain(data)
}

#[cfg(target_os = "linux")]
fn cached_handlers(dir: &Path, mime: &str) -> Option<Vec<String>> {
    let file = dir.join("mimeinfo.cache");
    if !file.is_file() {
        return None;
    }
    let index = KeyFile::new();
    index.load_from_file(file, KeyFileFlags::NONE).ok()?;
    Some(
        index
            .string_list("MIME Cache", mime)
            .ok()?
            .iter()
            .map(|id| id.to_string())
            .collect(),
    )
}

#[cfg(target_os = "linux")]
fn cache_position(dir: &Path, mime: &str, handler: &str) -> Option<usize> {
    cached_handlers(dir, mime)?
        .iter()
        .position(|id| id == handler)
}

#[cfg(target_os = "linux")]
fn cached_before(cache: &[String], handler: &str, other: &str) -> Option<usize> {
    cache
        .iter()
        .take_while(|id| id.as_str() != other)
        .position(|id| id == handler)
}

#[cfg(target_os = "linux")]
#[derive(Clone, Copy)]
enum CacheKey {
    Preserve,
    Generic,
    GioOnly,
}

#[cfg(target_os = "linux")]
#[derive(Clone, Copy)]
enum CacheAdjustment<'a> {
    Preserve(&'a str),
    Route {
        order: &'a [String],
        skip: usize,
        leader: Option<&'a str>,
        key: CacheKey,
    },
    Repair {
        missing: &'a [String],
        local: &'a [String],
        expose: bool,
    },
}

#[cfg(target_os = "linux")]
struct CacheLock(std::fs::File);

#[cfg(target_os = "linux")]
impl Drop for CacheLock {
    fn drop(&mut self) {
        // A concurrent fork can keep the open file description alive
        // until exec. Release our lock even while a duplicate exists.
        let _ = self.0.unlock();
    }
}

#[cfg(target_os = "linux")]
fn lock_cache(path: &Path, deadline: Instant) -> Result<CacheLock, Box<dyn std::error::Error>> {
    use std::os::unix::fs::OpenOptionsExt;

    // A new index has no ETag and replacement changes its inode. Keep
    // one stable lock across both profiles. NFS needs a writable file.
    let lock = std::fs::File::options()
        .write(true)
        .create(true)
        .truncate(false)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_NOCTTY)
        .open(path.with_file_name(".openclaw-mimeinfo.lock"))?;
    if !lock.metadata()?.is_file() {
        return Err("Unexpected desktop cache lock".into());
    }
    loop {
        match lock.try_lock() {
            Ok(()) => return Ok(CacheLock(lock)),
            Err(std::fs::TryLockError::WouldBlock) if Instant::now() < deadline => {
                std::thread::sleep(std::time::Duration::from_millis(5));
            }
            Err(err) => return Err(err.into()),
        }
    }
}

#[cfg(target_os = "linux")]
fn update_cached_handler(
    path: &Path,
    mime: &str,
    handler: &str,
    position: Option<usize>,
    adjustment: Option<CacheAdjustment<'_>>,
    deadline: Instant,
) -> Result<(), Box<dyn std::error::Error>> {
    use gtk::gio::{
        self,
        prelude::{FileExt, FileExtManual},
    };

    const GROUP: &str = "MIME Cache";
    let _lock = lock_cache(path, deadline)?;
    if path.is_symlink() || (path.try_exists()? && !path.is_file()) {
        return Err("Unexpected desktop cache path".into());
    }
    let cache = KeyFile::new();
    let file = gio::File::for_path(path);
    let (mut data, etag) = match file.load_contents(gio::Cancellable::NONE) {
        Ok((bytes, etag)) => {
            let text = std::str::from_utf8(&bytes)?;
            cache.load_from_data(text, KeyFileFlags::NONE)?;
            (text.to_owned(), etag)
        }
        Err(err) if err.matches(gio::IOErrorEnum::NotFound) && position.is_some() => {
            (String::new(), None)
        }
        Err(err) => return Err(err.into()),
    };
    // Generic xdg-mime takes the first cached ID without checking whether
    // it still exists. Keep the other IDs in their original relative order.
    let previous = if cache.has_group(GROUP) && cache.has_key(GROUP, mime)? {
        Some(cache.value(GROUP, mime)?)
    } else {
        None
    };
    // Treat a missing row like an empty row. The very first insertion
    // can already need a GIO-only key to preserve a system handler.
    let entries = previous
        .as_deref()
        .unwrap_or_default()
        .split_terminator(';');
    let mut ids = Vec::new();
    let mut key = CacheKey::Preserve;
    let mut first = None;
    let mut skip = 0;
    let mut append = &[][..];
    match adjustment {
        Some(CacheAdjustment::Repair {
            missing,
            local,
            expose,
        }) if previous.is_some()
            && entries
                .clone()
                .take(missing.len())
                .eq(missing.iter().map(String::as_str)) =>
        {
            skip = missing.len();
            if position == Some(0) {
                append = local;
                if expose {
                    key = CacheKey::Generic;
                }
            }
        }
        // Only promote a fallback while its complete row still matches.
        // A withdrawal still removes its own ID after a concurrent edit.
        Some(CacheAdjustment::Route {
            order,
            skip: missing,
            leader,
            key: desired,
        }) => {
            if entries.clone().eq(order.iter().map(String::as_str)) {
                skip = missing;
                first = leader;
                key = desired;
                ids.extend(first);
            } else if position.is_some() {
                return Ok(());
            }
        }
        _ => {}
    }
    ids.extend(
        entries
            .skip(skip)
            .filter(|id| *id != handler && Some(*id) != first && !id.is_empty()),
    );
    for id in append {
        if !ids.contains(&id.as_str()) {
            ids.push(id.as_str());
        }
    }
    if let Some(index) = position {
        // A first user index masks both a directory scan and a system
        // index. Retain XDG's choice unless another writer filled the row.
        if ids.is_empty() {
            if let Some(CacheAdjustment::Preserve(id)) = adjustment {
                ids.push(id);
            }
        }
        ids.insert(index.min(ids.len()), handler);
    }
    // GLib normalizes spaces before '='. Even removing an ID from our
    // own row must not make an invisible fallback win in generic XDG.
    let mut group = false;
    let mut offset = 0;
    let mut end = None;
    let mut row = None;
    for line in data.split_inclusive('\n') {
        let start = offset;
        offset += line.len();
        if line.trim_start().starts_with('[') {
            group = line.trim() == "[MIME Cache]";
        }
        if group {
            end = Some(offset);
            if line
                .split_once('=')
                .is_some_and(|(key, _)| key.trim() == mime)
                && row.replace(start..offset).is_some()
            {
                return Err("Ambiguous desktop cache row".into());
            }
        }
    }
    if row.is_some() != previous.is_some() {
        return Err("Unexpected desktop cache format".into());
    }
    let mut replacement = String::new();
    let insert = end.unwrap_or(data.len());
    if !ids.is_empty() {
        if row.is_none() && insert > 0 && !data[..insert].ends_with('\n') {
            replacement.push('\n');
        }
        if end.is_none() {
            replacement.push_str("[MIME Cache]\n");
        }
        // GLib ignores space before '='. Generic xdg-utils 1.1.3 and
        // 1.2.1 search for the literal "type=". Keep a quoted command
        // discoverable by GIO without importing a menu ID into this row.
        match key {
            CacheKey::Preserve => replacement.push_str(
                row.as_ref()
                    .and_then(|range| data[range.clone()].split_once('='))
                    .map_or(mime, |(key, _)| key),
            ),
            CacheKey::Generic => replacement.push_str(mime),
            CacheKey::GioOnly => {
                replacement.push_str(mime);
                replacement.push(' ');
            }
        }
        replacement.push_str(&format!("={};\n", ids.join(";")));
    }
    let range = row.unwrap_or(insert..insert);
    if data[range.clone()] == replacement {
        return Ok(());
    }
    data.replace_range(range, &replacement);
    file.replace_contents(
        data.as_bytes(),
        etag.as_deref(),
        false,
        gio::FileCreateFlags::REPLACE_DESTINATION,
        gio::Cancellable::NONE,
    )?;
    Ok(())
}

#[cfg(target_os = "linux")]
enum PackageLauncher {
    DropsUrl(PathBuf),
    ForwardsUrl(PathBuf),
    Separate(PathBuf),
    Offline(PathBuf),
    Missing,
    Other,
}

#[cfg(target_os = "linux")]
impl PackageLauncher {
    // A separate working installation owns its command and priority.
    // Its stock ID still participates in association removals.
    fn independent(&self) -> bool {
        matches!(self, Self::Separate(_) | Self::Other)
    }
}

#[cfg(target_os = "linux")]
fn installed_handler(id: &str) -> bool {
    use gtk::gio::{prelude::AppInfoExt, AppInfo};

    // A working router need not advertise the scheme. A MIME-filtered
    // lookup would mistake its cache entry for an unavailable command.
    AppInfo::all()
        .iter()
        .any(|app| app.id().as_deref() == Some(id))
}

#[cfg(target_os = "linux")]
fn read_desktop(path: &Path, bytes: &mut Vec<u8>, limit: u64) -> std::io::Result<bool> {
    use std::{io::Read, os::unix::fs::OpenOptionsExt};

    let file = std::fs::File::options()
        .read(true)
        .custom_flags(libc::O_NONBLOCK | libc::O_NOCTTY)
        .open(path)?;
    bytes.clear();
    file.take(limit + 1).read_to_end(bytes)?;
    Ok(bytes.len() as u64 <= limit)
}

#[cfg(target_os = "linux")]
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
enum UriDelivery {
    Missing,
    // A disconnected executable may return. Only 1.1.3 will deliver
    // a URI through a file field, and it never tries a lower copy.
    OfflineFile,
    Offline,
    ProgramOnly,
    // A file field works on 1.1.3 and a lower copy on 1.2.1.
    // Neither improves on the other. Keep the earlier entry on ties.
    OneOpener,
    BothOpeners,
    Explicit,
}

#[cfg(target_os = "linux")]
impl UriDelivery {
    fn can_forward(self) -> bool {
        !matches!(self, Self::Missing | Self::ProgramOnly)
    }
}

#[cfg(target_os = "linux")]
fn generic_program(entry: &str) -> Option<(&str, UriDelivery)> {
    // Both generic xdg-open versions read Exec without checking TryExec
    // or requiring GLib to parse the rest of the desktop file.
    let mut desktop = false;
    for line in entry.lines() {
        if line.starts_with('[') {
            desktop = line == "[Desktop Entry]";
        } else if desktop {
            if let Some(exec) = line.strip_prefix("Exec=") {
                let mut args = exec.split_ascii_whitespace();
                let program = args.next()?;
                // Both generic openers append the URI only if no field was
                // expanded. 1.2.1 rejects file fields on URI-only requests.
                let mut delivery = UriDelivery::BothOpeners;
                for arg in args {
                    match arg {
                        "%f" | "%F" => return Some((program, UriDelivery::OneOpener)),
                        "%c" | "%i" if delivery == UriDelivery::BothOpeners => {
                            delivery = UriDelivery::ProgramOnly
                        }
                        "%u" | "%U" => delivery = UriDelivery::Explicit,
                        _ => {}
                    }
                }
                return Some((program, delivery));
            }
        }
    }
    None
}

#[cfg(target_os = "linux")]
fn generic_paths(dir: &Path, id: &str) -> impl Iterator<Item = PathBuf> {
    let direct = (id.ends_with(".desktop") && !id.contains('/')).then(|| dir.join(id));
    let vendor = direct
        .as_ref()
        .and_then(|_| id.split_once('-'))
        .filter(|(prefix, _)| !matches!(*prefix, "" | "." | ".."))
        .map(|(prefix, file)| dir.join(prefix).join(file));
    direct.into_iter().chain(vendor)
}

#[cfg(target_os = "linux")]
fn generic_desktop(dir: &Path, id: &str) -> std::io::Result<Option<PathBuf>> {
    use std::io::ErrorKind;

    for path in generic_paths(dir, id) {
        // A named link can point to a disconnected drive. Its slot
        // still belongs to the launcher even while the target is away.
        match path.symlink_metadata() {
            Ok(file) if file.is_file() || file.is_symlink() => return Ok(Some(path)),
            Ok(_) => {}
            Err(e) => match e.kind() {
                ErrorKind::NotFound | ErrorKind::NotADirectory => {}
                _ => return Err(e),
            },
        }
    }
    Ok(None)
}

#[cfg(target_os = "linux")]
#[derive(Clone, Copy, PartialEq, Eq)]
enum RouteCheck {
    Candidate,
    Selected,
    Menu,
}

#[cfg(target_os = "linux")]
fn generic_handler(path: &Path, check: RouteCheck) -> std::io::Result<UriDelivery> {
    let mut bytes = Vec::new();
    if !path.metadata()?.is_file() || !read_desktop(path, &mut bytes, 1024 * 1024)? {
        return Err(std::io::Error::other("Incomplete desktop command"));
    }
    Ok(generic_delivery(&String::from_utf8_lossy(&bytes), check))
}

#[cfg(target_os = "linux")]
fn generic_command(
    dir: &Path,
    id: &str,
    check: RouteCheck,
) -> std::io::Result<Option<UriDelivery>> {
    use std::io::ErrorKind;

    // xdg-open tries the first readable direct or vendor entry. Before
    // overriding another menu, leave an unavailable launcher its place
    // until we can tell whether its command accepts URLs.
    for path in generic_paths(dir, id) {
        match generic_handler(&path, check) {
            Ok(command) => return Ok(Some(command)),
            Err(e) => match e.kind() {
                ErrorKind::PermissionDenied if check != RouteCheck::Menu => {}
                ErrorKind::NotFound | ErrorKind::NotADirectory => {
                    if check == RouteCheck::Menu
                        && (path.is_symlink()
                            || path.parent().is_some_and(|p| p.is_symlink() && !p.exists()))
                    {
                        return Err(e);
                    }
                }
                _ => return Err(e),
            },
        }
    }
    Ok(None)
}

#[cfg(target_os = "linux")]
fn generic_delivery(entry: &str, check: RouteCheck) -> UriDelivery {
    let Some((cmd, support)) = generic_program(entry) else {
        return UriDelivery::Missing;
    };
    // Another desktop can have a different PATH. A relative command can
    // receive a URL, but its presence here cannot rule out a lower route.
    let trust_lookup = check != RouteCheck::Menu || Path::new(cmd).is_absolute();
    if trust_lookup && glib::find_program_in_path(cmd).is_some() {
        support
    } else if cmd.starts_with('"') || support == UriDelivery::ProgramOnly {
        UriDelivery::Missing
    } else if support == UriDelivery::OneOpener {
        UriDelivery::OfflineFile
    } else {
        UriDelivery::Offline
    }
}

#[cfg(target_os = "linux")]
fn generic_route(
    id: &str,
    mut planned: Option<UriDelivery>,
    check: RouteCheck,
) -> std::io::Result<UriDelivery> {
    // 1.1.3 stops at the first readable file. 1.2.1 can still
    // use a lower copy after a missing executable or a file-only field.
    let mut first = None;
    let mut delivery = |support| match support {
        UriDelivery::Missing
        | UriDelivery::OfflineFile
        | UriDelivery::Offline
        | UriDelivery::OneOpener => {
            // After a quoted first command, a lower URI command can still
            // resume delivery on 1.2.1 when its drive comes back.
            if first.is_none()
                || first == Some(UriDelivery::Missing) && support == UriDelivery::Offline
            {
                first = Some(support);
            }
            None
        }
        UriDelivery::ProgramOnly => Some(first.unwrap_or(support)),
        _ => Some(match first {
            Some(s) if s < UriDelivery::ProgramOnly => UriDelivery::OneOpener,
            Some(UriDelivery::OneOpener) => UriDelivery::BothOpeners,
            _ => support,
        }),
    };
    // Both openers finish each root before moving to the next. A nested
    // user command can shadow a direct system entry with the same ID.
    for dir in application_directories() {
        // Replace only the user copy. Later roots still participate
        // when the new command is quoted or unavailable.
        let direct = match planned.take() {
            Some(support) => Some(support),
            None => generic_command(&dir, id, check)?,
        };
        if let Some(support) = direct {
            if let Some(route) = delivery(support) {
                return Ok(route);
            }
            if support == UriDelivery::OneOpener {
                continue;
            }
        }
        // A client's shell and locale decide sibling order. A new fallback
        // must work in every order. Keep an existing route if any can work.
        let mut found = None;
        let mut stops_menu = false;
        let mut optional_parent: Option<PathBuf> = None;
        if nested_match(std::iter::once(dir), id, check, |child| {
            if let Some(value) = generic_command(child, id, check)? {
                if check == RouteCheck::Menu {
                    // A client that finds a file-only command returns from
                    // this directory. Only other clients see its descendants.
                    // The depth-first walk finishes one subtree at a time.
                    let optional = direct == Some(UriDelivery::OfflineFile)
                        || optional_parent
                            .as_deref()
                            .is_some_and(|p| child.starts_with(p));
                    if value == UriDelivery::ProgramOnly {
                        stops_menu |= !optional;
                        return Ok(DirectoryVisit::Skip);
                    }
                    if value == UriDelivery::OfflineFile && !optional {
                        optional_parent = Some(child.to_owned());
                    }
                }
                let previous = found.unwrap_or(value);
                found = Some(if check == RouteCheck::Candidate {
                    previous.min(value)
                } else {
                    // After a quoted command only 1.2.1 can continue. Keep a
                    // returning URI command ahead of a file-only sibling.
                    std::cmp::max_by_key(previous, value, |s| {
                        let file = matches!(s, UriDelivery::OneOpener | UriDelivery::OfflineFile);
                        (s.can_forward(), check == RouteCheck::Menu && !file, *s)
                    })
                });
                if check == RouteCheck::Menu && value == UriDelivery::OneOpener {
                    return Ok(DirectoryVisit::Skip);
                }
            }
            Ok(DirectoryVisit::Descend)
        })? {
            return Err(std::io::Error::other("Incomplete desktop search"));
        }
        if let Some(route) = found.and_then(&mut delivery) {
            return Ok(route);
        }
        if stops_menu {
            return Ok(first.unwrap_or(UriDelivery::ProgramOnly));
        }
    }
    Ok(first.unwrap_or(UriDelivery::Missing))
}

#[cfg(target_os = "linux")]
fn nested_launcher(roots: impl Iterator<Item = PathBuf>, id: &str) -> std::io::Result<bool> {
    nested_match(roots, id, RouteCheck::Selected, |dir| {
        Ok(if generic_desktop(dir, id)?.is_some() {
            DirectoryVisit::Found
        } else {
            DirectoryVisit::Descend
        })
    })
}

#[cfg(target_os = "linux")]
fn nested_match(
    roots: impl Iterator<Item = PathBuf>,
    id: &str,
    check: RouteCheck,
    check_directory: impl FnMut(&Path) -> std::io::Result<DirectoryVisit>,
) -> std::io::Result<bool> {
    // Both generic openers retry the same filename (or vendor/file)
    // beneath every child directory. A stale-looking ID can still work.
    if !id.ends_with(".desktop") || id.contains('/') {
        return Ok(false);
    }
    // A link to a detached directory can hide the requested basename.
    // Preserve the other menu without treating it as an installed launcher.
    walk_applications(roots, check_directory, |_, _, item| {
        Ok(check == RouteCheck::Menu && item == DesktopItem::UnresolvedLink)
    })
}

#[cfg(target_os = "linux")]
fn missing_launcher(id: &str) -> bool {
    id.ends_with(".desktop")
        && !id.contains(['/', ';', '\\', '\n', '\r'])
        && application_directories().all(|dir| matches!(has_other_entry(&dir, id, None), Ok(false)))
        && matches!(nested_launcher(application_directories(), id), Ok(false))
}

#[cfg(target_os = "linux")]
fn resolved_handler(id: &str) -> bool {
    // Protect every possible route. Unlike 1.1.3, 1.2.1 keeps looking
    // below a user launcher whose command is unavailable.
    installed_handler(id)
        || application_directories().any(|dir| {
            generic_command(&dir, id, RouteCheck::Selected).map_or(true, |found| {
                found.is_some_and(|support| support >= UriDelivery::ProgramOnly)
            })
        })
        || nested_launcher(application_directories(), id).unwrap_or(true)
}

#[cfg(target_os = "linux")]
fn literal_default(file: &Path, mime: &str, id: &str) -> bool {
    // Generic xdg-mime anchors a mimeapps.list key at column zero but
    // searches defaults.list without that anchor. Neither permits a space
    // before '='. Falling through to a system cache can hide this difference.
    let Ok(contents) = std::fs::read_to_string(file) else {
        return false;
    };
    let key = format!("{mime}=");
    let legacy = file.ends_with("defaults.list");
    let mut defaults = false;
    for line in contents.split('\n') {
        let line = if legacy { line.trim_start() } else { line };
        if line.starts_with('[') {
            defaults = line.starts_with("[Default Applications]");
        } else if defaults {
            if let Some(ids) = line.strip_prefix(&key) {
                return ids.split(';').next() == Some(id);
            }
        }
    }
    false
}

#[cfg(target_os = "linux")]
fn generic_leader(file: &Path, mime: &str) -> Option<String> {
    // Both generic resolvers use grep, then cut at '=' and ';'. Parsing
    // this as a key file accepts "type =id" and can hide the real winner.
    if !file.is_file() {
        return None;
    }
    let key = format!("{mime}=");
    let text = std::fs::read_to_string(file).ok()?;
    let row = text.split('\n').find(|line| line.contains(&key))?;
    Some(row.split('=').nth(1)?.split(';').next()?.to_owned())
}

#[cfg(target_os = "linux")]
struct MenuLeader {
    id: String,
    explicit: bool,
}

#[cfg(target_os = "linux")]
fn menu_leader(dir: &Path, prefix: &str, mime: &str) -> Option<MenuLeader> {
    ["defaults.list", "mimeinfo.cache"]
        .into_iter()
        .find_map(|name| {
            generic_leader(&dir.join(format!("{prefix}{name}")), mime).map(|id| MenuLeader {
                id,
                explicit: name == "defaults.list",
            })
        })
        .filter(|entry| !entry.id.is_empty())
}

#[cfg(target_os = "linux")]
fn indexed_route(dir: &Path, prefix: &str, mime: &str) -> Option<String> {
    // The menu pair and then the plain pair in this directory both
    // precede any lower directory. Only plain entries are shared.
    let menu = (!prefix.is_empty() && !prefix.contains('/')).then_some(prefix);
    menu.into_iter()
        .chain([""])
        .find_map(|prefix| menu_leader(dir, prefix, mime))
        .map(|entry| entry.id)
}

#[cfg(target_os = "linux")]
fn menu_conflict(
    roots: impl Iterator<Item = PathBuf>,
    mime: &str,
    conflicts: impl Fn(&MenuLeader) -> bool,
) -> std::io::Result<bool> {
    let mut resolved = std::collections::HashSet::new();
    for dir in roots.filter(|dir| dir.is_dir()) {
        for item in std::fs::read_dir(&dir)? {
            let item = item?;
            let name = item.file_name();
            let Some(name) = name.to_str() else {
                continue;
            };
            let Some(prefix) = name
                .strip_suffix("defaults.list")
                .or_else(|| name.strip_suffix("mimeinfo.cache"))
            else {
                continue;
            };
            if prefix.is_empty() || resolved.contains(prefix) {
                continue;
            }
            // Follow menu symlinks like xdg-mime. Defer on special files
            // or unreadable preferences when the prior route is uncertain.
            if !item.path().is_file()
                || (name.ends_with("defaults.list")
                    && KeyFile::new()
                        .load_from_file(item.path(), KeyFileFlags::NONE)
                        .is_err())
            {
                return Ok(true);
            }
            if let Some(entry) = menu_leader(&dir, prefix, mime) {
                if conflicts(&entry) {
                    return Ok(true);
                }
                resolved.insert(prefix.to_owned());
            }
        }
        // XDG tries both indexes for this prefix and then the plain pair
        // before moving down a directory. A plain hit masks every lower menu.
        if menu_leader(&dir, "", mime).is_some() {
            break;
        }
    }
    Ok(false)
}

#[cfg(target_os = "linux")]
fn backup_conflict(roots: impl Iterator<Item = PathBuf>, mime: &str, exclude: &[&str]) -> bool {
    declared_backup(roots, mime, |id| !exclude.contains(&id)).unwrap_or(true)
}

#[cfg(target_os = "linux")]
enum DirectoryVisit {
    Descend,
    Skip,
    Found,
}

#[cfg(target_os = "linux")]
#[derive(PartialEq, Eq)]
enum DesktopItem {
    Launcher,
    Index,
    Unlisted,
    UnresolvedLink,
}

#[cfg(target_os = "linux")]
fn any_desktop_file(
    roots: impl Iterator<Item = PathBuf>,
    visit: impl FnMut(&Path, &Path, DesktopItem) -> std::io::Result<bool>,
) -> std::io::Result<bool> {
    walk_applications(roots, |_| Ok(DirectoryVisit::Descend), visit)
}

#[cfg(target_os = "linux")]
fn visible_entry(name: &OsStr) -> bool {
    // The shell globs for both *.desktop and */ omit dotfiles.
    !name.as_encoded_bytes().starts_with(b".")
}

#[cfg(target_os = "linux")]
fn covered_local_alias(dir: &Path, path: &Path) -> bool {
    // Linux follows at most 40 symlinks per lookup (path_resolution(7)).
    // A chain of 41 local links cannot reach a directory on a returning drive.
    let mut link = path.to_owned();
    for _ in 0..=40 {
        let Ok(target) = link.read_link() else {
            return false;
        };
        let peer = dir.join(target);
        let Some(name) = peer.file_name() else {
            return false;
        };
        if peer.parent() != Some(dir) {
            return false;
        }
        // A visible sibling gets its own check and may resolve with one
        // fewer hop. Follow hidden peers only while they stay in this directory.
        if visible_entry(name) {
            return true;
        }
        link.set_file_name(name);
    }
    true
}

#[cfg(target_os = "linux")]
fn walk_applications(
    roots: impl Iterator<Item = PathBuf>,
    mut directory: impl FnMut(&Path) -> std::io::Result<DirectoryVisit>,
    mut visit: impl FnMut(&Path, &Path, DesktopItem) -> std::io::Result<bool>,
) -> std::io::Result<bool> {
    use std::{collections::HashSet, os::unix::fs::MetadataExt};

    // Generic xdg-mime searches desktop files recursively when there is
    // no index. GIO omits even valid declarations while Exec is offline.
    // Limit traversal and defer a new offer on incomplete evidence.
    let mut count = 0;
    let mut visited = HashSet::new();
    for root in roots {
        let mut directories = vec![root.clone()];
        while let Some(dir) = directories.pop() {
            // A nested link can reach another root first. Revisit the
            // root for its index and unprefixed IDs, but break cycles.
            let at_root = dir == root;
            let metadata = match dir.metadata() {
                Err(error) if at_root && error.kind() == std::io::ErrorKind::NotFound => continue,
                Ok(metadata) if at_root && !metadata.is_dir() => continue,
                result => result?,
            };
            if !visited.insert((metadata.dev(), metadata.ino())) && !at_root {
                continue;
            }
            // The opener tries both the ID and vendor/file before listing
            // children. Either lookup can succeed in a search-only directory.
            if !at_root {
                match directory(&dir)? {
                    DirectoryVisit::Found => return Ok(true),
                    DirectoryVisit::Skip => continue,
                    DirectoryVisit::Descend => {}
                }
            }
            let entries = match std::fs::read_dir(&dir) {
                Err(error) if !at_root && error.kind() == std::io::ErrorKind::PermissionDenied => {
                    if visit(&root, &dir, DesktopItem::Unlisted)? {
                        return Ok(true);
                    }
                    continue;
                }
                result => result?,
            };
            for item in entries {
                let item = item?;
                count += 1;
                if count > 4096 {
                    return Ok(true);
                }
                if !visible_entry(&item.file_name()) {
                    continue;
                }
                let path = item.path();
                let metadata = match path.metadata() {
                    Ok(metadata) => metadata,
                    Err(error) => {
                        if !path.is_symlink() || !visit(&root, &path, DesktopItem::UnresolvedLink)?
                        {
                            continue;
                        }
                        if error.raw_os_error() == Some(libc::ELOOP)
                            && covered_local_alias(&dir, &path)
                        {
                            continue;
                        }
                        return Ok(true);
                    }
                };
                if metadata.is_dir() {
                    directories.push(path);
                    continue;
                }
                // Generic XDG also tries menu-prefixed indexes. A cache
                // can supply a URL even when MimeType has no delimiter.
                let index = at_root
                    && item
                        .file_name()
                        .as_encoded_bytes()
                        .ends_with(b"mimeinfo.cache");
                if (!index && path.extension() != Some(OsStr::new("desktop")))
                    || !metadata.is_file()
                {
                    continue;
                }
                let kind = if index {
                    DesktopItem::Index
                } else {
                    DesktopItem::Launcher
                };
                if visit(&root, &path, kind)? {
                    return Ok(true);
                }
            }
        }
    }
    Ok(false)
}

#[cfg(target_os = "linux")]
fn declared_backup(
    roots: impl Iterator<Item = PathBuf>,
    mime: &str,
    candidate: impl Fn(&str) -> bool,
) -> std::io::Result<bool> {
    let mut remaining = 16 * 1024 * 1024;
    let token = format!("{mime};");
    let mut bytes = Vec::new();
    any_desktop_file(roots, |root, path, kind| {
        let index = match kind {
            // A new association needs a complete search for competing apps.
            DesktopItem::Unlisted => return Ok(true),
            DesktopItem::UnresolvedLink => return Ok(false),
            DesktopItem::Index => true,
            DesktopItem::Launcher => false,
        };
        let id = path
            .strip_prefix(root)
            .expect("entry below application directory")
            .to_string_lossy()
            .replace('/', "-");
        if !index && !candidate(&id) {
            return Ok(false);
        }
        let limit = remaining.min(1024 * 1024);
        if !read_desktop(path, &mut bytes, limit)? {
            return Ok(true);
        }
        remaining -= bytes.len() as u64;
        // The cacheless grep includes the delimiter. A final
        // bare value cannot deliver until indexed.
        if !index && !String::from_utf8_lossy(&bytes).contains(&token) {
            return Ok(false);
        }
        let entry = KeyFile::new();
        if let Err(error) =
            entry.load_from_bytes(&glib::Bytes::from(bytes.as_slice()), KeyFileFlags::NONE)
        {
            if !index && error.matches(glib::KeyFileError::Parse) {
                // Generic XDG greps for the type and extracts Exec
                // even if a different line is invalid for GIO.
                return Ok(generic_program(&String::from_utf8_lossy(&bytes)).is_some());
            }
            return Err(std::io::Error::other(error));
        }
        if index {
            return Ok(entry.string_list("MIME Cache", mime).is_ok_and(|ids| {
                ids.iter()
                    .any(|id| id.ends_with(".desktop") && !id.contains('/') && candidate(id))
            }));
        }
        let group = "Desktop Entry";
        // A missing command can return. A declaration without
        // any launch mechanism cannot receive a URL.
        let launchable = entry
            .value(group, "Exec")
            .is_ok_and(|s| !s.trim().is_empty())
            || entry.boolean(group, "DBusActivatable").unwrap_or(false);
        Ok(launchable
            && entry.value(group, "MimeType").is_ok_and(|types| {
                types
                    .split_inclusive(';')
                    .any(|ty| ty.trim_start() == token)
            }))
    })
}

#[cfg(target_os = "linux")]
struct LegacyProfile {
    id: String,
    offline: bool,
    live: bool,
    removal: Option<bool>,
}

#[cfg(target_os = "linux")]
fn lists_handler(entry: &KeyFile, group: &str, mime: &str, id: &str) -> bool {
    entry
        .string_list(group, mime)
        .is_ok_and(|ids| ids.iter().any(|item| item.as_str() == id))
}

#[cfg(target_os = "linux")]
impl LegacyProfile {
    fn leads(&self, gio: &str, cache: &[String]) -> bool {
        self.live && self.id == gio && cache.first() == Some(&self.id)
    }

    // Resolve the old ID in priority order. A choice for the separate
    // launcher can live in a different file and supersedes inheritance.
    fn observe(&mut self, entry: &KeyFile, mime: &str, generated: &str, associations: bool) {
        if lists_handler(entry, DEFAULTS, mime, generated)
            || (associations && lists_handler(entry, "Added Associations", mime, generated))
        {
            self.removal = Some(false);
        } else if associations && self.removal.is_none() {
            // If a broken file lists both, GIO reads additions first.
            if lists_handler(entry, "Added Associations", mime, &self.id) {
                self.removal = Some(false);
            } else if lists_handler(entry, "Removed Associations", mime, &self.id) {
                self.removal = Some(true);
            }
        }
    }
}

#[cfg(target_os = "linux")]
fn missing_default(
    ids: &[glib::GStringPtr],
    package: &str,
    launcher: &PackageLauncher,
    legacy: Option<&LegacyProfile>,
) -> bool {
    // The old profile's first choice is still ours with offline backups.
    // A package ID alone cannot establish that ownership across a list.
    matches!(ids, [first, ..] if legacy.is_some_and(|old| old.offline && old.id == first.as_str()))
        || matches!(ids, [only] if only.as_str() == package && !launcher.independent())
}

#[cfg(target_os = "linux")]
fn named_backup(
    roots: impl Iterator<Item = PathBuf>,
    mime: &str,
    id: &str,
    indexed: bool,
    prefix: &str,
    [retired, generated]: [&str; 2],
) -> bool {
    if prefix.contains('/')
        || !id.ends_with(".desktop")
        || id.contains(['/', ';', '\\', '\n', '\r'])
    {
        return false;
    }
    // Generic XDG tries the menu index before the plain one in each root.
    // Resolve the same filename as xdg-open, rejecting ambiguous IDs.
    let roots: Vec<_> = roots.collect();
    if !prefix.is_empty() {
        // A shared row wins even without the prefix. Keep the plain
        // session's first launcher through an outage, or its directory
        // scan when there is no index to name the recipient.
        let conflict = match roots.iter().find_map(|dir| indexed_route(dir, "", mime)) {
            Some(other) => {
                other != id
                    && (roots
                        .iter()
                        .any(|dir| !matches!(generic_desktop(dir, &other), Ok(None)))
                        || nested_launcher(roots.iter().cloned(), &other).unwrap_or(true))
            }
            None => backup_conflict(roots.iter().cloned(), mime, &[id, retired, generated]),
        };
        if conflict {
            return false;
        }
    }
    // XDG resolves the desktop ID and its launcher in separate searches.
    // Either can be in a higher root. Never inherit a shadowed command.
    let leader = roots
        .iter()
        .find_map(|dir| indexed_route(dir, prefix, mime));
    if leader.as_deref().map_or(indexed, |first| first != id)
        || (prefix.is_empty()
            && leader.is_none()
            && backup_conflict(roots.iter().cloned(), mime, &[id, retired, generated]))
    {
        return false;
    }
    let mut launcher = None;
    for dir in roots {
        let Ok(path) = generic_desktop(&dir, id) else {
            return false;
        };
        if has_other_entry(&dir, id, path.as_deref()).unwrap_or(true) {
            return false;
        }
        if let Some(path) = path {
            if launcher.as_ref().is_some_and(|found| found != &path) {
                return false;
            }
            launcher = Some(path);
        }
    }
    launcher.as_deref().is_some_and(|path| {
        let mut bytes = Vec::new();
        !path.is_symlink()
            && path.is_file()
            && read_desktop(path, &mut bytes, 1024 * 1024).unwrap_or(false)
            && backup_declares(&bytes, mime, false)
    })
}

#[cfg(target_os = "linux")]
fn backup_declares(bytes: &[u8], mime: &str, allow_dbus: bool) -> bool {
    let entry = KeyFile::new();
    let group = "Desktop Entry";
    entry
        .load_from_bytes(&glib::Bytes::from(bytes), KeyFileFlags::NONE)
        .is_ok()
        && entry
            .value(group, "Type")
            .is_ok_and(|kind| kind.as_str() == "Application")
        && !entry.boolean(group, "Hidden").unwrap_or(false)
        && (entry
            .value(group, "Exec")
            .is_ok_and(|exec| !exec.trim().is_empty())
            || (allow_dbus && entry.boolean(group, "DBusActivatable").unwrap_or(false)))
        && lists_handler(&entry, group, "MimeType", mime)
}

#[cfg(target_os = "linux")]
fn local_fallbacks(
    applications: &Path,
    mime: &str,
    exclude: &[&str],
) -> std::io::Result<Vec<String>> {
    // GIO omits offline programs. Only a stale user row needs this scan,
    // and only the local declarations for this scheme can be appended.
    let mut local = Vec::new();
    let mut remaining = 16 * 1024 * 1024;
    let mut bytes = Vec::new();
    let incomplete = any_desktop_file(
        std::iter::once(applications.to_owned()),
        |root, path, kind| {
            // This scan only appends discoverable fallbacks. Cached IDs
            // were checked by name, including in search-only directories.
            if kind != DesktopItem::Launcher {
                return Ok(false);
            }
            let Some(relative) = path.strip_prefix(root).ok().and_then(Path::to_str) else {
                return Ok(false);
            };
            let id = relative.replace('/', "-");
            if exclude.contains(&id.as_str()) || id.contains([';', '\\', '\n', '\r']) {
                return Ok(false);
            }
            if !read_desktop(path, &mut bytes, remaining.min(1024 * 1024))? {
                return Ok(true);
            }
            remaining -= bytes.len() as u64;
            if backup_declares(&bytes, mime, true) && !has_other_entry(root, &id, Some(path))? {
                local.push(id);
            }
            Ok(false)
        },
    )?;
    if incomplete {
        return Err(std::io::Error::other("Incomplete local desktop index"));
    }
    local.sort_unstable();
    local.dedup();
    Ok(local)
}

#[cfg(target_os = "linux")]
fn saved_registration(
    mime: &str,
    generated: &str,
    package: &str,
    (launcher, local_declaration): (&PackageLauncher, Option<bool>),
    (xdg, gio): (Option<&str>, &str),
    (installed, may_offer, mut legacy_profile): (bool, bool, Option<LegacyProfile>),
    (user_cache, advertises): (&[String], bool),
) -> Result<(Registration, bool, Vec<KeyFile>), Box<dyn std::error::Error>> {
    let query_failed = xdg.is_none();
    let xdg = xdg.unwrap_or_default();
    let bare = matches!(launcher, PackageLauncher::DropsUrl(_)).then_some(package);
    let installed_xdg = std::cell::LazyCell::new(|| resolved_handler(xdg));
    let active = |id: &str| !id.is_empty() && (id == gio || (id == xdg && *installed_xdg));
    let mut others: Vec<_> = [xdg, gio]
        .into_iter()
        .filter(|id| !id.is_empty() && *id != generated && Some(*id) != bare)
        .collect();
    // A stale cache can disagree with GIO even when GIO finds the old
    // package that drops URLs. Drop only the stale result. Saved choices
    // still count below, including a temporarily unavailable router.
    let stale_index = xdg != gio
        && others.contains(&xdg)
        && application_directories().any(|dir| cache_position(&dir, mime, xdg).is_some())
        && !active(xdg);
    // GIO skips missing commands. When XDG has no usable answer, the
    // local index still orders implicit handlers after saved choices.
    let no_xdg = xdg.is_empty() || stale_index;
    let mut repair = if stale_index {
        others.retain(|id| *id != xdg);
        Registration::RecoverXdg
    } else {
        Registration::Repair
    };
    // A shared cache slot can mask a lower backup, or keep the
    // current desktop's selection reachable in another session.
    let settled = |choice: &Option<Registration>| {
        matches!(
            choice,
            Some(
                Registration::Keep
                    | Registration::Selected {
                        desktop_only: false,
                        ..
                    }
            )
        )
    };
    let indexed = user_cache.iter().any(|id| id == generated);
    // A missing launcher can reclaim its slot unless a rebuild might
    // sort it ahead of an earlier backup. A surviving file without the
    // declaration records a withdrawal, even before reindexing.
    let existing_slot = indexed
        && (advertises
            || (!installed
                && user_cache
                    .iter()
                    .take_while(|id| id.as_str() != generated)
                    .all(|id| id == gio)));
    let backup = |id: &str| !id.is_empty() && id != gio && id != generated;
    // A new user entry precedes system backups. Without an index,
    // generic xdg-mime also scans the applications' own declarations.
    let has_backup = || {
        use gtk::gio::{prelude::AppInfoExt, AppInfo};

        // GIO skips disconnected programs. A rebuild can sort our entry
        // ahead of a returning backup even in the user's own index.
        let candidate = |id: &str| backup(id) && Some(id) != bare;
        let other = |app: &AppInfo| app.id().as_deref().is_none_or(candidate);
        // A removable installation can lose its desktop file too. While
        // a saved router works, defer a new offer until its index clears.
        user_cache
            .iter()
            .any(|id| candidate(id) && id.ends_with(".desktop") && !id.contains('/'))
            || AppInfo::all_for_type(mime).iter().any(other)
            || backup_conflict(
                application_directories(),
                mime,
                &[generated, gio, bare.unwrap_or_default()],
            )
    };
    let mut selected = None;
    let mut higher_default = false;
    let mut check_association = true;
    let user_package = local_declaration.is_some();
    // Explicit removals name the ID in the index, even if the file
    // disappeared or is a user-owned alias. Only a stock local
    // declaration can imply a withdrawal without a saved removal.
    let cached_package = user_cache.iter().any(|id| id == package);
    let mut index_package = local_declaration == Some(true)
        && matches!(launcher, PackageLauncher::ForwardsUrl(_))
        && user_cache.is_empty()
        && gio.is_empty()
        && (xdg == package || query_failed);
    let mut check_package = cached_package || !matches!(launcher, PackageLauncher::Other);
    let mut package_removed = false;
    let mut local_lists = Vec::new();
    let mut collect_local = !user_cache.is_empty();
    let mut added = false;
    let mut removed = false;
    let mut desktop_router = false;
    let mut offline_choice = false;
    let mut names: Vec<_> = std::env::var("XDG_CURRENT_DESKTOP")
        .unwrap_or_default()
        .split(':')
        .filter(|id| !id.is_empty() && !id.contains('/'))
        .map(|id| format!("{}-mimeapps.list", id.to_ascii_lowercase()))
        .collect();
    names.push("mimeapps.list".to_owned());
    'preferences: for (dir, legacy) in mime_directories() {
        for name in names.iter().map(String::as_str).chain(legacy) {
            let file = dir.join(name);
            if !file.try_exists()? {
                continue;
            }
            let entry = KeyFile::new();
            if let Err(error) = entry.load_from_file(&file, KeyFileFlags::NONE) {
                // GIO skips malformed files and checks lower priorities.
                if error.matches(glib::KeyFileError::Parse) {
                    continue;
                }
                return Err(error.into());
            }
            // MIME Applications §3. Only generic lists can add or remove
            // associations. The first mention wins through the directory
            // containing our launcher, even without a saved default.
            let associations = check_association && name == "mimeapps.list";
            // Other desktop IDs have their own first mention. Reuse the
            // same files if a stale cache later needs local fallbacks.
            if collect_local && name == "mimeapps.list" {
                local_lists.push(entry.clone());
            }
            // A per-desktop default can still open a withdrawn handler.
            // Only a shared choice can cancel the inherited opt-out.
            let desktop_only = name != "mimeapps.list" && name != "defaults.list";
            if !desktop_only {
                if let Some(old) = &mut legacy_profile {
                    old.observe(&entry, mime, generated, associations);
                }
            }
            // The package and generated launcher can have different
            // first mentions. A lower removal cannot undo a user addition.
            if check_package && name == "mimeapps.list" {
                if lists_handler(&entry, "Added Associations", mime, package) {
                    check_package = false;
                } else if lists_handler(&entry, "Removed Associations", mime, package) {
                    index_package = false;
                    package_removed = true;
                    check_package = false;
                }
            }
            if associations {
                let lists = |group| lists_handler(&entry, group, mime, generated);
                // GIO can still select a desktop default from a lower
                // directory. Resolve it before applying a shared removal.
                added = lists("Added Associations");
                removed = !added && lists("Removed Associations");
                check_association = !removed && !added;
            }
            if removed && selected.is_some() {
                if collect_local || (check_package && cached_package) {
                    continue;
                }
                break 'preferences;
            }
            if settled(&selected) && others.is_empty() {
                continue;
            }
            // GLib can load the key file but reject an escape in this
            // value. GIO still considers defaults in later files.
            let Ok(ids) = entry.string_list(DEFAULTS, mime) else {
                continue;
            };
            let Some((first, rest)) = ids.split_first() else {
                continue;
            };
            // Legacy defaults.list can also name a shared backup. Membership
            // protects its existing slot independently of cache promotion.
            let shared = !desktop_only
                && matches!(
                    selected,
                    Some(Registration::Selected {
                        desktop_only: true,
                        ..
                    })
                );
            if shared {
                if ids.iter().any(|id| id.as_str() == generated) {
                    selected = None;
                } else {
                    higher_default = true;
                }
            }
            if desktop_router && first.as_str() != gio {
                selected = Some(Registration::Keep);
                others.clear();
            }
            if selected.is_some() {
                // One resolver can honor a different, lower-priority file.
                // Protect that explicit choice, unlike an implicit fallback
                // found just by scanning installed desktop entries.
                if (!existing_slot
                    && matches!(selected, Some(Registration::Offer { .. }))
                    && ids.iter().any(|id| backup(id.as_str())))
                    || ids
                        .iter()
                        .any(|id| others.contains(&id.as_str()) && active(id))
                {
                    selected = Some(Registration::Keep);
                    others.clear();
                }
                continue;
            }
            let fallback =
                (shared || gio != first.as_str()) && rest.iter().any(|id| id.as_str() == generated);
            if first.as_str() != generated && !fallback {
                // Even an older package that loses the URL is an explicit
                // choice. Overriding it would survive a package upgrade.
                if ids.iter().any(|id| active(id)) {
                    // Other sessions share the user index. A rebuild can
                    // sort a new candidate first, so only a shared saved
                    // preference protects the router across desktops.
                    let user_defaults = name == "defaults.list"
                        && dir == glib::user_data_dir().join("applications");
                    // An explicit backup is reachable even without a cache row.
                    let named = rest.iter().any(|id| id.as_str() == generated);
                    let native_backup = named && installed && advertises && !may_offer;
                    let agreed = !higher_default
                        && first.as_str() == gio
                        && gio != package
                        && (gio == xdg
                            || (query_failed
                                && legacy_profile
                                    .as_ref()
                                    .is_some_and(|old| old.leads(gio, user_cache))));
                    // A lone desktop choice can be repeated in the shared
                    // list. Only that confirmation makes a new offer safe.
                    if agreed && desktop_only && rest.is_empty() {
                        desktop_router = true;
                        continue;
                    }
                    desktop_router = false;
                    // Older xdg-utils try only the first saved ID. A new
                    // user slot can hide a backup, but repairing a command
                    // in an existing slot preserves the previous order.
                    let eligible = agreed
                        && (installed || may_offer)
                        && (name == "mimeapps.list" || user_defaults)
                        && literal_default(&file, mime, gio)
                        && (existing_slot || !rest.iter().any(|id| backup(id.as_str())));
                    let protect_backup = eligible && may_offer && !existing_slot && has_backup();
                    selected = Some(if native_backup {
                        // The saved list identifies this backup even while
                        // the selected router is still available.
                        Registration::RepairCommand { named_backup: true }
                    } else if eligible && (named || !protect_backup) {
                        Registration::Offer {
                            user_defaults,
                            protect_backup,
                        }
                    } else {
                        Registration::Keep
                    });
                    others.clear();
                    continue;
                }
                higher_default = true;
                // The same backup can also head a lower defaults.list.
                // Its priority is already protected in the new user row.
                if matches!(repair, Registration::BehindBackup) && first.as_str() == xdg {
                    continue;
                }
                // Only fall back after checking the entire list for a
                // working choice. Keep the file intact for returning apps.
                if !offline_choice
                    && missing_default(&ids, package, launcher, legacy_profile.as_ref())
                {
                    others.retain(|id| *id != first.as_str());
                    // Only the retired first choice belongs to this profile.
                    // xdg-utils 1.1.3 needs the first cache slot to reach a
                    // named backup as soon as its command returns.
                    if !xdg.is_empty()
                        && xdg != first.as_str()
                        && rest.iter().any(|id| id.as_str() == xdg)
                    {
                        repair = if user_cache.first().is_some_and(|id| id == xdg) {
                            if stale_index && missing_launcher(xdg) {
                                Registration::RecoverXdg
                            } else {
                                Registration::Repair
                            }
                        } else if user_cache.is_empty()
                            && named_backup(
                                application_directories(),
                                mime,
                                xdg,
                                stale_index,
                                &std::env::var("XDG_MENU_PREFIX").unwrap_or_default(),
                                [first.as_str(), generated],
                            )
                        {
                            others.retain(|id| *id != xdg);
                            Registration::BehindBackup
                        } else {
                            Registration::Keep
                        };
                    }
                    continue;
                }
                offline_choice = true;
                continue;
            }
            // Older xdg-utils need the cache to reach a named fallback,
            // even one returning after an outage. Without a user entry,
            // XDG can resolve a legacy defaults.list before the system cache.
            let leader = user_cache.first().map_or(xdg, String::as_str);
            selected = Some(Registration::Selected {
                desktop_only,
                shared_fallback: fallback
                    && no_xdg
                    // A confirmed stale slot cannot deliver to the higher
                    // offline choice. That choice wins on its return.
                    && (!higher_default || stale_index)
                    && name == "mimeapps.list"
                    // GIO can fall through to a cached router while the
                    // command is offline. Preserve any earlier saved choice.
                    && !ids.iter().take_while(|id| id.as_str() != generated).any(|id| active(id))
                    && (user_cache.is_empty() || (stale_index && leader == xdg)),
                promote_quoted: !higher_default
                    && name == "mimeapps.list"
                    && first.as_str() == generated
                    && !rest.iter().any(|id| id.as_str() == leader),
            });
            others.retain(|id| !ids.iter().any(|fallback| fallback.as_str() == *id));
            // A per-desktop first choice still owns its command when
            // GIO and XDG disagree on a lower fallback. Merely appearing
            // later in that list must not displace a working selection.
            if !offline_choice
                && first.as_str() == generated
                && (desktop_only || no_xdg || xdg == gio || (indexed && xdg == generated))
            {
                others.clear();
            }
        }
        // Each desktop ID stops inheriting removals at its own directory.
        // A system package can sit below our generated user launcher.
        if legacy.is_some() {
            collect_local = false;
            // The declaration stays withdrawn after its cache slot is
            // gone. An explicit addition above still takes precedence.
            if check_package && local_declaration == Some(false) {
                package_removed = true;
            }
            if !matches!(launcher, PackageLauncher::ForwardsUrl(path) | PackageLauncher::Separate(path) | PackageLauncher::DropsUrl(path) | PackageLauncher::Offline(path) if path.parent() != Some(dir.as_path()))
            {
                check_package = false;
            }
            check_association = false;
        }
        if settled(&selected)
            && others.is_empty()
            && !check_package
            && !collect_local
            && !check_association
            && !legacy_profile
                .as_ref()
                .is_some_and(|old| old.removal == Some(true))
        {
            break;
        }
    }
    // Withdrawing the package and moving the selected AppImage can
    // happen together. Resolve both IDs before admitting either write.
    let resolve = |action| Ok((action, package_removed, local_lists));
    if removed
        || legacy_profile
            .as_ref()
            .is_some_and(|old| old.removal == Some(true))
    {
        // GIO follows explicit defaults independently of associations.
        // A lower removal withdraws discovery, not the saved command.
        return resolve(Registration::Removed {
            selected: matches!(selected, Some(Registration::Selected { .. })),
        });
    }
    if desktop_router {
        // Both resolvers chose the desktop's own router. Another desktop
        // can still need the recorded native slot. A conflicting shared
        // preference can depend on the old command remaining unavailable.
        if selected.is_none() && installed && existing_slot && !may_offer {
            return resolve(Registration::RepairCommand {
                named_backup: false,
            });
        }
        return resolve(Registration::Keep);
    }
    // A saved selection already outranks the cache. Restoring its command
    // must not promote it in other desktops that share the same index.
    let other = |entry: &MenuLeader| entry.id != generated;
    if let Some(mut action) = selected {
        match &mut action {
            Registration::Offer { .. }
                if !existing_slot
                    && menu_conflict(application_directories(), mime, |entry| {
                        backup(&entry.id)
                    })? =>
            {
                return resolve(Registration::Keep);
            }
            Registration::Selected {
                shared_fallback,
                promote_quoted,
                ..
            } if user_cache.is_empty()
                && (*shared_fallback || *promote_quoted)
                && menu_conflict(application_directories(), mime, other)? =>
            {
                // Generic XDG can skip a quoted command. Keep its working
                // menu route even when GIO selects the quoted command.
                *shared_fallback = false;
                *promote_quoted = false;
            }
            _ => {}
        }
        return resolve(action);
    }
    // GIO can have no handler precisely because the user removed the
    // package. Registering another copy under a new ID undoes that
    // decision. The generated ID can still have its own explicit choice.
    if package_removed && !added {
        return resolve(if installed && advertises {
            Registration::RepairCommand {
                named_backup: false,
            }
        } else {
            Registration::Keep
        });
    }
    // A menu can still name an offline command returned by XDG. Creating
    // a user entry would take over even after the command comes back.
    let leader = if matches!(repair, Registration::BehindBackup) {
        xdg
    } else {
        generated
    };
    if (user_cache.is_empty() || stale_index)
        && menu_conflict(application_directories(), mime, |entry| entry.id != leader)?
    {
        return resolve(Registration::Keep);
    }
    // Repair an indexed fallback behind offline choices. A custom or
    // shadowed package ID can belong to another app on a missing drive.
    if offline_choice {
        if installed
            && gio.is_empty()
            && !launcher.independent()
            && (no_xdg || xdg == generated || xdg == package)
            && indexed
        {
            return resolve(repair);
        }
        return resolve(Registration::Keep);
    }
    // Generic XDG scans desktop files without an index. GIO needs the
    // association indexed even if XDG already found the stock package.
    if index_package && !backup_conflict(application_directories(), mime, &[package]) {
        return resolve(Registration::IndexPackage);
    }
    let unindexed_package = !user_package
        && gio.is_empty()
        && xdg == package
        && matches!(launcher, PackageLauncher::ForwardsUrl(_));
    // After a failed query the first index can displace a cacheless
    // router even if our launcher file survived a partial installation.
    // The offline stock test entry is the one being recovered.
    if query_failed
        && user_cache.is_empty()
        && (gio.is_empty() || gio == generated || Some(gio) == bare)
    {
        let legacy = legacy_profile
            .as_ref()
            .filter(|old| old.offline)
            .map_or("", |old| old.id.as_str());
        let stock = if user_package || launcher.independent() {
            ""
        } else {
            package
        };
        if backup_conflict(application_directories(), mime, &[generated, stock, legacy]) {
            // A cacheless route needs the moved command, but a new
            // index could take over when a different app is selected.
            return resolve(Registration::RepairCommand {
                named_backup: false,
            });
        }
    }
    if others.is_empty() || unindexed_package {
        // A failed XDG query alone does not establish a stale slot.
        // Here the original launcher and its offline target both match.
        if query_failed
            && legacy_profile
                .as_ref()
                .is_some_and(|old| old.offline && user_cache.first() == Some(&old.id))
        {
            return resolve(Registration::RecoverXdg);
        }
        return resolve(repair);
    }
    // Even the launcher file can be gone while generic XDG still tries
    // its earlier cache slot. A failed query alone cannot prove this.
    let earlier = cached_before(user_cache, generated, gio).is_some();
    if gio == generated || (!installed && (xdg.is_empty() || !earlier)) {
        return resolve(Registration::Keep);
    }
    if (no_xdg && earlier) || (xdg == generated && !*installed_xdg) {
        return resolve(repair);
    }
    // GIO can prefer a user addition even while generic XDG opens the
    // first cache entry. A move should repair only the recorded command.
    resolve(if added {
        Registration::RepairCommand {
            named_backup: false,
        }
    } else {
        Registration::Keep
    })
}

#[cfg(target_os = "linux")]
fn xdg_default(mime: &str, deadline: Instant, generic: bool) -> Result<String, String> {
    // Reserve two fifths for GIO and file lookup. The resolver gets
    // two fifths and its process group one fifth to exit. GNU timeout
    // interprets zero as unlimited, so never spawn after expiry.
    let grace = deadline
        .saturating_duration_since(Instant::now())
        .as_secs_f64()
        / 5.0;
    if grace == 0.0 {
        return Err("Desktop lookup budget exhausted".into());
    }
    let mut query = Command::new("timeout");
    if generic {
        query.env("XDG_CURRENT_DESKTOP", "X-Generic");
    }
    let output = query
        .arg("-k")
        .arg(grace.to_string())
        .arg((2.0 * grace).to_string())
        .args(["xdg-mime", "query", "default", mime])
        .output()
        .map_err(|err| format!("xdg-mime query failed: {err}"))?;
    let id = std::str::from_utf8(&output.stdout)
        .map_err(|err| format!("Invalid desktop handler: {err}"))?
        .trim();
    // Some xdg-utils versions exit with 4 when no handler exists.
    let unassigned = output.status.code() == Some(4) && id.is_empty() && output.stderr.is_empty();
    if !output.status.success() && !unassigned {
        return Err(format!("xdg-mime query failed: {}", output.status));
    }
    Ok(id.to_owned())
}

#[cfg(target_os = "linux")]
fn handler_id(binary: &OsStr, profile: Option<&str>) -> String {
    // Tauri used the binary name alone. Keep that ID for existing desktop
    // preferences, but isolate the hand-test profile that ships the same binary name.
    let name = binary.to_string_lossy();
    match profile {
        Some(profile) => format!("{name}-{profile}-handler.desktop"),
        None => format!("{name}-handler.desktop"),
    }
}

#[cfg(target_os = "linux")]
fn legacy_test_target(path: &Path, binary: &OsStr, product: &str, mime: &str) -> Option<PathBuf> {
    // Tauri used one ID for both builds. Registering the second scheme
    // prepended it to MimeType but kept the first product's Name.
    let entry = KeyFile::new();
    const GROUP: &str = "Desktop Entry";
    if path.is_symlink()
        || !path.is_file()
        || entry
            .load_from_file(path, KeyFileFlags::KEEP_TRANSLATIONS)
            .is_err()
        || entry.groups().len() != 1
    {
        return None;
    }
    let field = |key: &str| entry.value(GROUP, key).ok();
    let ordinary = "x-scheme-handler/openclaw";
    let types = field("MimeType");
    let name = field("Name");
    // A Tauri rollback can restore the ordinary type while retaining
    // our withdrawal marker. Recognize both states of the same launcher.
    let both = types.as_deref() == Some(&format!("{mime};{ordinary};"))
        || types.as_deref() == Some(&format!("{ordinary};{mime};"));
    let withdrawn = field(WITHDRAWN).as_deref() == Some(ordinary)
        && (both || types.as_deref() == Some(&format!("{mime};")));
    if entry.keys(GROUP).ok()?.len() != 6 + usize::from(withdrawn) {
        return None;
    }
    let shared = withdrawn || both;
    let command = field("Exec")?;
    let old = desktop_path(&command)?;
    // The last build to launch wrote Exec, independent of Name.
    let image = |name| product_image(&old, name) || release_filename(&old, name).is_some();
    (field("Type").as_deref() == Some("Application")
        && field("Terminal").as_deref() == Some("false")
        && field("NoDisplay").as_deref() == Some("true")
        && (shared || types.as_deref() == Some(mime))
        && (name.as_deref() == Some(product) || (shared && name.as_deref() == Some("OpenClaw")))
        && command.starts_with('"')
        && (old.file_name() == Some(binary) || image(product) || (shared && image("OpenClaw"))))
    .then_some(old)
}

#[cfg(target_os = "linux")]
fn run_registration(
    deadline: Instant,
    work: impl FnOnce(&dyn Fn() -> std::io::Result<()>) -> Result<(), Box<dyn std::error::Error>>
        + Send
        + 'static,
) -> Result<(), Box<dyn std::error::Error>> {
    use std::sync::mpsc::{sync_channel, RecvTimeoutError};

    // GIO, menu files and executable paths can all touch the same
    // stalled mount. Use one deadline for the entire lookup. A zero-size
    // channel ensures that a late worker cannot start writing.
    let (request, ready) = sync_channel(0);
    let worker = std::thread::Builder::new().spawn(move || {
        let admitted = std::cell::OnceCell::new();
        work(&|| {
            // A pending send can rendezvous with a late receiver.
            if *admitted.get_or_init(|| request.send(()).is_ok() && Instant::now() < deadline) {
                Ok(())
            } else {
                Err(std::io::Error::other("Desktop registration expired"))
            }
        })
        .map_err(|error| error.to_string())
    })?;
    let remaining = deadline.saturating_duration_since(Instant::now());
    if matches!(
        ready.recv_timeout(remaining),
        Err(RecvTimeoutError::Timeout)
    ) {
        return Err("Desktop lookup timed out. Link registration deferred.".into());
    }
    // No write was needed, or the first write was admitted in time.
    // Finish an admitted update before publishing the panel bridge.
    worker
        .join()
        .map_err(|_| "Desktop lookup failed")?
        .map_err(Into::into)
}

#[cfg(target_os = "linux")]
pub(crate) fn register_linux(
    app: &tauri::AppHandle,
    scheme: &str,
) -> Result<(), Box<dyn std::error::Error>> {
    let app = app.clone();
    let scheme = scheme.to_owned();
    let deadline = Instant::now() + crate::operation_timeout("desktop.linux-link-lookup", 5_000);
    run_registration(deadline, move |begin_write| {
        register_handler(&app, &scheme, deadline, begin_write)
    })
}

#[cfg(target_os = "linux")]
fn desktop_filename(info: &gtk::gio::AppInfo) -> Option<PathBuf> {
    use gtk::glib::prelude::ObjectExt;
    info.find_property("filename")
        .filter(|spec| spec.flags().contains(glib::ParamFlags::READABLE))
        .and_then(|_| info.property_value("filename").get::<PathBuf>().ok())
}

#[cfg(target_os = "linux")]
fn gio_accepts_uri(info: &gtk::gio::AppInfo) -> bool {
    use gtk::gio::{dbus_is_name, prelude::AppInfoExt};
    if info.supports_uris() {
        return true;
    }
    // GDesktopAppInfo checks Exec for %u/%U, but sends Open to the
    // service named by the resolved file even when Exec is absent.
    let Some(path) = desktop_filename(info) else {
        return false;
    };
    let Some(name) = path
        .file_name()
        .and_then(OsStr::to_str)
        .and_then(|s| s.strip_suffix(".desktop"))
    else {
        return false;
    };
    let entry = KeyFile::new();
    let mut bytes = Vec::new();
    !name.starts_with(':')
        && dbus_is_name(name)
        && path.is_file()
        && read_desktop(&path, &mut bytes, 1024 * 1024).unwrap_or(false)
        && entry
            .load_from_bytes(&glib::Bytes::from_owned(bytes), KeyFileFlags::NONE)
            .is_ok()
        && entry
            .boolean("Desktop Entry", "DBusActivatable")
            .unwrap_or(false)
}

#[cfg(target_os = "linux")]
fn register_handler(
    app: &tauri::AppHandle,
    scheme: &str,
    deadline: Instant,
    begin_write: &dyn Fn() -> std::io::Result<()>,
) -> Result<(), Box<dyn std::error::Error>> {
    use gtk::gio::{prelude::AppInfoExt, AppInfo};
    use tauri::Manager;

    // Tauri sets the default unconditionally. Its is_registered() cannot
    // distinguish an unassigned scheme from another app's selection.
    let mime = format!("x-scheme-handler/{scheme}");
    let default = xdg_default(&mime, deadline, false)
        .inspect_err(|error| eprintln!("Deep-link lookup unavailable: {error}"));
    // Older xdg-utils can miss a valid quoted Exec. GIO can skip a missing
    // AppImage that is still in the xdg-mime cache. Respect both lookups.
    let current = AppInfo::default_for_uri_scheme(scheme);
    let exe = tauri::utils::platform::current_exe()?;
    let Some(name) = exe.file_name() else {
        return Ok(());
    };
    let product = &app.package_info().name;
    let appimage = app.env().appimage;
    let target = appimage.as_deref().map(Path::new).unwrap_or(&exe);
    let exec = desktop_exec(target);
    let needs_quotes = exec.as_deref().is_some_and(|line| line.starts_with('"'));
    let profile = crate::test_profile::profile();
    let generated = handler_id(name, profile);
    let launcher = format!("{product}.desktop");
    let current_id = current.as_ref().and_then(|info| info.id());
    if current.is_some() && current_id.is_none() {
        return Ok(());
    }
    // GIO skips entries with missing executables. A working launcher in a
    // later data directory can have the same ID as the stale file we read.
    let owns_entry =
        |id: &str, path: Option<&Path>, command: Option<&OsStr>| -> std::io::Result<bool> {
            if current_id.as_deref() == Some(id) {
                // GDesktopAppInfo identifies the resolved file even when
                // D-Bus activation omits Exec. An ID alone can be shadowed.
                let Some(info) = current.as_ref() else {
                    return Ok(false);
                };
                let resolved = desktop_filename(info);
                return Ok(path.is_some()
                    && resolved.as_deref() == path
                    && info.commandline().as_deref().map(Path::as_os_str) == command);
            }
            // If both commands are offline, the saved ID alone cannot tell us
            // which one should resume handling links when it returns.
            for dir in application_directories() {
                if has_other_entry(&dir, id, path)? {
                    return Ok(false);
                }
            }
            Ok(true)
        };
    // A remaining package entry can still win xdg-mime after the program
    // leaves PATH. Verify its command on disk, even when GIO skips it.
    let applications = app.path().data_dir()?.join("applications");
    let prior_order = cached_handlers(&applications, &mime).unwrap_or_default();
    let index = applications.join("mimeinfo.cache");
    let visible = std::cell::LazyCell::new(|| generic_leader(&index, &mime).is_some());
    let planned = std::cell::Cell::new(None);
    let lookup = |id: &str, check| {
        let user = if id == generated { planned.get() } else { None };
        generic_route(id, user, check)
    };
    let generic_route = |id: &str| {
        let check = if prior_order.first().is_some_and(|first| first == id) && *visible {
            RouteCheck::Selected
        } else {
            RouteCheck::Candidate
        };
        lookup(id, check)
    };
    // A quoted user command can still lead 1.2.1 to a working
    // copy of the selected ID in a later data directory.
    let selected_route = || {
        prior_order.first() == Some(&generated)
            && generic_route(&generated).is_ok_and(|s| s > UriDelivery::ProgramOnly)
    };
    let lower_route = || {
        let prefix = std::env::var("XDG_MENU_PREFIX").unwrap_or_default();
        application_directories()
            .skip(1)
            .find_map(|dir| indexed_route(&dir, &prefix, &mime))
    };
    // A database rebuild can normalize a GIO-only row. Check that the
    // system package is still the next generic route before restoring it.
    let system_package = || {
        // A nested user command can shadow the package even though
        // GIO resolves the ID to the stock system launcher.
        if !prior_order.is_empty()
            && (selected_route()
                || !generic_route(&launcher).is_ok_and(|s| s > UriDelivery::ProgramOnly))
        {
            return false;
        }
        if let Ok(id) = &default {
            if prior_order.is_empty() {
                return id == &launcher;
            }
            if prior_order.first() != Some(id) && id != &launcher {
                return false;
            }
        }
        // A failed desktop query says nothing about generic XDG. A
        // verified system row can still carry the URL while GIO uses
        // the image, both at first launch and after a cache rebuild.
        lower_route().as_ref() == Some(&launcher)
            && prior_order
                .iter()
                .all(|id| id == &generated || missing_launcher(id))
    };
    let entry = KeyFile::new();
    let mut local_declaration = None;
    let package = if let Ok(path) = entry.load_from_data_dirs(
        Path::new("applications").join(&launcher),
        KeyFileFlags::NONE,
    ) {
        let command = entry.value("Desktop Entry", "Exec").ok();
        let exec = command.as_deref().map(OsStr::new);
        let stock = exec == Some(name)
            || command.as_deref() == Some(&format!("{} %u", name.to_string_lossy()));
        if !stock
            || entry.value("Desktop Entry", "Name").ok().as_deref() != Some(product.as_str())
            || custom_launch(&entry).unwrap_or(true)
        {
            PackageLauncher::Other
        } else if !owns_entry(&launcher, Some(&path), exec)? {
            // An alias of the system package has two paths but one
            // desktop ID. Honor its removal without claiming the command.
            PackageLauncher::Separate(path)
        } else {
            // Generic xdg-open can pass a URL without a field code. Both
            // package forms retain a local opt-out even when off PATH.
            if path == applications.join(&launcher) && !path.is_symlink() {
                local_declaration = Some(lists_handler(&entry, "Desktop Entry", "MimeType", &mime));
            }
            let binary = glib::find_program_in_path(name);
            if binary.is_none() {
                PackageLauncher::Offline(path)
            } else if exec == Some(name)
                && needs_quotes
                && (path.starts_with(&applications) || !system_package())
            {
                // Only a lower package can keep serving generic XDG
                // through its own index when we add a GIO-only row.
                PackageLauncher::Separate(path)
            } else if exec == Some(name) {
                PackageLauncher::DropsUrl(path)
            } else if local_declaration.is_none()
                && binary.is_some_and(|command| {
                    appimage.is_some()
                        || needs_quotes
                        || command.canonicalize().ok().as_ref() != Some(&exe)
                })
            {
                PackageLauncher::Separate(path)
            } else {
                PackageLauncher::ForwardsUrl(path)
            }
        }
    } else if owns_entry(&launcher, None, None)? {
        PackageLauncher::Missing
    } else {
        PackageLauncher::Other
    };
    // Inspect the entry Tauri would rewrite even if GIO skipped it because
    // its executable is missing. A temporarily unavailable wrapper is still
    // a user choice, including when both lookups fall back to no handler.
    let file = applications.join(&generated);
    let linked = file.is_symlink();
    let installed = linked || file.try_exists()?;
    let entry = KeyFile::new();
    // A link occupies the ID even if its target is gone. Never edit it.
    // Defer an invalid launcher's error until the separate package
    // preference has been resolved.
    let read_commands = || -> Result<_, glib::Error> {
        if !installed || linked {
            return Ok((None, None));
        }
        entry.load_from_file(
            &file,
            KeyFileFlags::KEEP_COMMENTS | KeyFileFlags::KEEP_TRANSLATIONS,
        )?;
        let field = |key: &str| {
            entry
                .has_key("Desktop Entry", key)?
                .then(|| entry.string("Desktop Entry", key))
                .transpose()
        };
        Ok((field("Exec")?, field(REGISTERED_EXEC)?))
    };
    let commands = read_commands();
    let declared = entry.value("Desktop Entry", "MimeType").ok();
    let types = declared.as_deref().unwrap_or_default();
    let advertises = types.split(';').any(|value| value == mime);
    let drops_url = matches!(package, PackageLauncher::DropsUrl(_));
    let legacy_profile = profile.and_then(|_| {
        let id = handler_id(name, None);
        let path = applications.join(&id);
        let old = legacy_test_target(&path, name, product, &mime)?;
        let command = format!("\"{}\" %u", old.display());
        if !owns_entry(&id, Some(&path), Some(OsStr::new(&command))).ok()? {
            return None;
        }
        // Match GIO's executable check for this user, not just mode
        // bits. A live symlink still cannot establish binary identity.
        let offline = match old.metadata() {
            Ok(file) => file.is_file() && glib::find_program_in_path(&old).is_none(),
            Err(error) => error.kind() == std::io::ErrorKind::NotFound,
        };
        Some(LegacyProfile {
            id,
            removal: None,
            live: !offline && old.symlink_metadata().is_ok_and(|file| file.is_file()),
            offline,
        })
    });
    // Both builds used the same ID. Its live command might belong to
    // either one. Offer the test handler behind the selected legacy slot
    // so the user can separate the schemes without changing ordinary links.
    let gio = current_id.as_deref().unwrap_or_default();
    let indexed_legacy = legacy_profile
        .as_ref()
        .is_some_and(|old| old.leads(gio, &prior_order));
    let may_offer = appimage.is_some() || indexed_legacy;
    let (action, package_removed, local_lists) = saved_registration(
        &mime,
        &generated,
        &launcher,
        (&package, local_declaration),
        (default.as_deref().ok(), gio),
        (installed, may_offer, legacy_profile),
        (&prior_order, advertises),
    )?;
    let evict_package = package_removed && prior_order.contains(&launcher);
    let command_only = matches!(action, Registration::RepairCommand { .. });
    let local_opt_out = |id: &str| {
        for list in &local_lists {
            if lists_handler(list, "Added Associations", &mime, id) {
                return false;
            }
            if lists_handler(list, "Removed Associations", &mime, id) {
                return true;
            }
        }
        false
    };
    // A withdrawal can expose a deleted or opted-out cache leader.
    // Keep offline launchers unless the user also withdrew them.
    let stale_prefix = |update_generated: bool| {
        let len = prior_order
            .iter()
            .take_while(|id| {
                if *id == &generated {
                    // The package-only write must keep a restored launcher.
                    return update_generated
                        || (!installed
                            && planned.get().is_none()
                            && (command_only || matches!(action, Registration::Keep))
                            && missing_launcher(id));
                }
                (evict_package && *id == &launcher)
                    || (*id != &launcher && local_opt_out(id))
                    || missing_launcher(id)
            })
            .count();
        &prior_order[..len]
    };
    let update = |id: &str, position, adjustment: Option<CacheAdjustment<'_>>| {
        begin_write()?;
        update_cached_handler(&index, &mime, id, position, adjustment, deadline)
    };
    let removed = matches!(action, Registration::Removed { .. });
    let lower = std::cell::LazyCell::new(lower_route);
    let excluded = |id: &str, exclude_generated: bool| {
        (exclude_generated && id == generated)
            || (package_removed && id == launcher)
            || local_opt_out(id)
    };
    // A desktop-only default can hide the shared GIO choice. Look up
    // each ID in GIO too. The generic openers may run a nested user file
    // while GIO resolves the same ID to a different system command.
    let handlers = std::cell::LazyCell::new(|| AppInfo::all_for_type(&mime));
    let accepts_uri = |id: &str| {
        if id == generated && planned.get().is_some() {
            return Some(true);
        }
        handlers
            .iter()
            .find(|app| app.id().as_deref() == Some(id))
            .map(gio_accepts_uri)
    };
    let gio_position = || {
        prior_order
            .iter()
            .position(|id| !excluded(id, removed) && accepts_uri(id) == Some(true))
    };
    // A deleted ID can mask the user's router even after both OpenClaw
    // entries have gone. Only trim a proven missing prefix ahead of the
    // existing GIO winner. Never add OpenClaw or move a surviving ID.
    if matches!(action, Registration::Keep)
        && !installed
        && !prior_order.contains(&generated)
        && !prior_order.contains(&launcher)
        && prior_order
            .first()
            .is_some_and(|id| id != gio && default.as_ref().ok() == Some(id))
        && *visible
        && current.as_ref().is_some_and(gio_accepts_uri)
        && !local_opt_out(gio)
    {
        let skip = prior_order
            .iter()
            .take_while(|id| missing_launcher(id))
            .count();
        if skip > 0
            && prior_order.get(skip).is_some_and(|id| id == gio)
            && generic_route(gio).is_ok_and(|s| s >= UriDelivery::BothOpeners)
        {
            let trim = CacheAdjustment::Route {
                order: &prior_order,
                skip,
                leader: None,
                key: CacheKey::Preserve,
            };
            return update(gio, Some(0), Some(trim));
        }
    }
    // A session backend can fail even though the generic opener reads
    // this row. Choose from the surviving files, after command repair.
    let route = |skip: usize, exclude_generated: bool, keep_first: bool| {
        let gio_position = std::cell::LazyCell::new(gio_position);
        let mut leader = None;
        let mut best = UriDelivery::ProgramOnly;
        for (i, id) in prior_order.iter().enumerate().skip(skip) {
            if excluded(id, exclude_generated) {
                continue;
            }
            // GIO may accept a different copy of this ID during an
            // outage. Keep the user's slot until its command returns.
            let support = generic_route(id);
            if keep_first
                && i == 0
                && matches!(
                    support,
                    Err(_) | Ok(UriDelivery::Offline | UriDelivery::OfflineFile)
                )
            {
                return None;
            }
            let Ok(support) = support else {
                continue;
            };
            let generic = support.min(UriDelivery::BothOpeners);
            // Removing a later ID must not change the leading receiver
            // even if just one version of xdg-open can reach it.
            if i == 0 && *visible && generic > UriDelivery::ProgramOnly {
                return Some(i);
            }
            if accepts_uri(id) == Some(false) {
                if gio_position.is_some_and(|position| position < i) {
                    continue;
                }
            } else if generic == UriDelivery::BothOpeners {
                // GIO can skip a working generic command because of
                // TryExec. Keep that command and GIO's own fallback.
                return Some(i);
            }
            if generic > best {
                leader = Some(i);
                best = generic;
            }
        }
        // Hiding the shared row changes every menu. A working route in
        // this menu's lower index cannot replace a usable local choice.
        leader.or_else(|| {
            lower
                .as_ref()
                .filter(|id| !excluded(id, exclude_generated))
                .filter(|id| generic_route(id).is_ok_and(|s| s > UriDelivery::ProgramOnly))
                .map(|_| prior_order.len())
        })
    };
    // A shared selection reaches the quoted launcher through the saved
    // list. Other sessions still need its slot when GIO is the only route.
    let shared_selection = matches!(
        action,
        Registration::Selected {
            desktop_only: false,
            ..
        }
    );
    let arrange = |skip, i: usize, expose| {
        let leader = prior_order.get(i).map(String::as_str);
        CacheAdjustment::Route {
            order: &prior_order,
            skip: if leader.is_none() && shared_selection {
                stale_prefix(true).len()
            } else {
                skip
            },
            leader,
            key: if leader.is_none() {
                CacheKey::GioOnly
            } else if expose {
                CacheKey::Generic
            } else {
                CacheKey::Preserve
            },
        }
    };
    // A shared row masks the plain index and every menu below it.
    // Check both directions before changing which openers see the row.
    let roots = || application_directories().skip(1);
    let plain = std::cell::LazyCell::new(|| roots().find_map(|dir| menu_leader(&dir, "", &mime)));
    let lower_conflict = |conflict: &dyn Fn(&MenuLeader) -> bool| {
        plain.as_ref().is_some_and(conflict)
            || menu_conflict(roots(), &mime, conflict).unwrap_or(true)
    };
    let serves = |id: &str, omit| {
        !excluded(id, omit) && generic_route(id).is_ok_and(|s| s > UriDelivery::ProgramOnly)
    };
    // Protect an existing menu selection through an outage. A launcher
    // that consumes only a name or icon cannot forward the URL on return.
    let competes = |id: &str, omit| {
        !excluded(id, omit) && lookup(id, RouteCheck::Menu).map_or(true, UriDelivery::can_forward)
    };
    let may_expose = |id: &str, omit| {
        *visible
            || !lower_conflict(&|other| {
                other.id != id && (other.explicit || competes(&other.id, omit))
            })
    };
    // When GIO needs this row, leave its receiver first and let generic
    // callers use the lower indexes. Yield a usable local alternative
    // only when both openers can deliver in every menu.
    let can_split = |i, omit| {
        !shared_selection
            && (i == prior_order.len()
                || plain.is_some()
                    && !lower_conflict(&|entry| {
                        excluded(&entry.id, omit)
                            || !generic_route(&entry.id)
                                .is_ok_and(|s| s >= UriDelivery::BothOpeners)
                    }))
    };
    let expose_repair = || prior_order.is_empty() || may_expose(&generated, false);
    // A desktop-specific preference can hide a package that generic
    // callers still reach. Ask about the shared scan only on withdrawal.
    let shared_default = std::cell::LazyCell::new(|| xdg_default(&mime, deadline, true));
    let withdraw = |include_generated| {
        let missing = stale_prefix(include_generated);
        let skip = missing.len();
        if (removed || evict_package) && skip < prior_order.len() {
            // Removing a later ID cannot promote a backup past an installed
            // router. The stale prefix already excludes deleted or withdrawn IDs.
            let first = &prior_order[0];
            let keep_first = *visible && skip == 0 && first != &generated && first != &launcher;
            let omit = include_generated || removed;
            // Without an index, generic XDG scans desktop declarations.
            // Keep a hidden row hidden if that scan still delivers the URL.
            let scan = lower.is_none() && !*visible;
            let queried = if scan && std::env::var_os("XDG_CURRENT_DESKTOP").is_some() {
                &*shared_default
            } else {
                &default
            }
            .as_deref()
            .unwrap_or_default();
            let expose = match lower.as_deref() {
                Some(id) => id.is_empty() || !competes(id, omit),
                None => !scan || queried.is_empty() || !serves(queried, omit),
            };
            let retained =
                gio_position().filter(|&i| i >= skip && !excluded(&prior_order[i], omit));
            if let Some(i) = route(skip, omit, keep_first).or(retained.filter(|_| expose)) {
                let expose = expose
                    && prior_order.get(i).is_some_and(|id| {
                        if !may_expose(id, omit) {
                            return false;
                        }
                        // A failed cacheless query leaves the old receiver
                        // unknown. Only expose a partial route if none can work.
                        generic_route(id).is_ok_and(|s| s >= UriDelivery::BothOpeners)
                            || !scan
                            || !queried.is_empty()
                            || !backup_conflict(
                                application_directories(),
                                &mime,
                                &[&generated, &launcher],
                            )
                    });
                // A quoted first choice can keep GIO while the system index
                // serves XDG. Keep an offline first choice visible for its return.
                if retained.is_some_and(|position| position < i && (!keep_first || position == 0)) {
                    if !*visible && !expose {
                        return arrange(skip, skip, false);
                    }
                    if *visible && can_split(i, omit) {
                        return arrange(skip, prior_order.len(), false);
                    }
                }
                if !keep_first {
                    return arrange(skip, i, expose);
                }
            }
        }
        CacheAdjustment::Repair {
            missing,
            local: &[],
            expose: false,
        }
    };
    let surviving_route = std::cell::LazyCell::new(|| {
        if prior_order.is_empty() || default.is_err() {
            return None;
        }
        let skip = stale_prefix(true).len();
        route(skip, true, false).map(|i| (skip, i))
    });
    let follow_router = || {
        let (skip, i) = (*surviving_route)?;
        if !*visible || !prior_order[..skip].contains(&generated) || selected_route() {
            return None;
        }
        if advertises && can_split(i, false) {
            return Some((Some(0), Some(arrange(skip, prior_order.len(), false))));
        }
        let position = (i < prior_order.len()).then_some(1);
        Some((position, Some(arrange(skip, i, false))))
    };
    // Resolve every route before the first write. An executable on a
    // stalled mount must not make startup join an admitted lookup.
    let local = std::cell::OnceCell::new();
    let mut clear_first = None;
    let mut save = false;
    let mut placement = None;
    let prepared = (|| -> Result<(), Box<dyn std::error::Error>> {
        let mut cached = prior_order.contains(&generated);
        // Match the original prefix before either ID disappears.
        let clear =
            || (removed || evict_package || !advertises && default.is_ok()).then(|| withdraw(true));
        // Removal names a desktop ID. We can retire its slot even when
        // we cannot read or do not own the file behind that ID.
        if linked || commands.is_err() {
            if removed && cached {
                clear_first = Some(clear());
            }
            return commands.map(|_| ()).map_err(Into::into);
        }
        let (command, registered) = commands?;
        if matches!(action, Registration::IndexPackage) {
            return Ok(());
        }
        let gio_only = matches!(action, Registration::Repair | Registration::RecoverXdg)
            && drops_url
            && needs_quotes;
        let adjustment = match action {
            Registration::BehindBackup => default.as_deref().ok().map(CacheAdjustment::Preserve),
            _ if gio_only => {
                // The bare package accepts a URL only from generic XDG.
                // Leave that lookup alone while giving GIO a %u command.
                Some(CacheAdjustment::Route {
                    order: &prior_order,
                    skip: prior_order.len(),
                    leader: None,
                    key: CacheKey::GioOnly,
                })
            }
            Registration::Repair
                if drops_url && default.as_deref().ok() == Some(launcher.as_str()) =>
            {
                Some(CacheAdjustment::Repair {
                    missing: &[],
                    local: &[],
                    expose: expose_repair(),
                })
            }
            // Moving a deleted leader behind us breaks XDG again on opt-out.
            // An offline command still has a launcher and keeps its priority.
            Registration::RecoverXdg
            | Registration::Selected {
                shared_fallback: true,
                ..
            } if default.is_ok() => {
                let missing = stale_prefix(true);
                let mut extra = Vec::new();
                if !prior_order.is_empty() {
                    extra = local_fallbacks(&applications, &mime, &[&generated, &launcher])?;
                    extra.retain(|id| !local_opt_out(id));
                }
                Some(CacheAdjustment::Repair {
                    missing,
                    local: local.get_or_init(|| extra),
                    expose: expose_repair(),
                })
            }
            _ => None,
        };
        let keep =
            command_only || matches!(action, Registration::Keep | Registration::Offer { .. });
        // Generic XDG takes the user's defaults.list before the cache without
        // probing Exec. In mimeapps.list it can skip even a valid quoted path.
        let shared_router = match action {
            Registration::Offer { user_defaults, .. } => {
                user_defaults
                    || indexed_legacy
                    || current
                        .as_ref()
                        .and_then(|info| info.commandline())
                        .is_some_and(|line| {
                            line.to_str()
                                .and_then(|s| s.split_ascii_whitespace().next())
                                .and_then(glib::find_program_in_path)
                                .is_some()
                        })
            }
            _ => false,
        };
        let offer = may_offer && shared_router;
        // The bare type in a legacy index is invisible to cacheless XDG.
        // Repairing that slot must not opt it into another discovery path.
        let preserve_discovery = keep && (!offer || (cached && advertises));
        let recover_xdg = matches!(action, Registration::RecoverXdg);
        // MIME Applications §2 permits per-desktop defaults but reserves
        // associations for the shared list. GIO can open a selected desktop
        // ID without advertising the scheme in every session.
        let explicit_only = matches!(
            action,
            Registration::Selected {
                desktop_only: true,
                ..
            } | Registration::Removed { selected: true }
        );
        if !installed && (preserve_discovery || (removed && !explicit_only)) {
            // An orphan in the user index still blocks the next router. A
            // nested or system launcher can legitimately share this ID.
            let orphan = current.is_some()
                && prior_order.first() == Some(&generated)
                && default.as_deref().map_or(true, |id| id == generated)
                && !selected_route();
            if (removed || orphan) && cached && owns_entry(&generated, None, None)? {
                clear_first = Some(clear());
            }
            return Ok(());
        }
        let version = app.package_info().version.to_string();
        let image_version = appimage.as_ref().map(|_| version.as_str());
        // XDG may still report the package we're removing. A repaired
        // command can become the first slot even without a saved default.
        let was_quoted = command.as_deref().is_some_and(|line| line.starts_with('"'));
        // GIO can open a quoted path while generic XDG uses the fallback.
        let quoted_fallback = needs_quotes
            && match action {
                Registration::Offer { protect_backup, .. } => protect_backup,
                Registration::Selected { .. } if surviving_route.is_some() => true,
                Registration::Selected { .. } => default.as_deref().map_or(true, |id| {
                    // The query saw the old executable. A move into a
                    // directory with spaces can expose the cached router.
                    if id == generated && prior_order.is_empty() {
                        return backup_conflict(
                            application_directories(),
                            &mime,
                            &[&generated, if package_removed { &launcher } else { "" }],
                        );
                    }
                    let id = if id == generated {
                        prior_order.first().map_or(id, String::as_str)
                    } else {
                        id
                    };
                    // Bare packages lose URLs in GIO but generic XDG
                    // appends the URL even without a field code.
                    !id.is_empty()
                        && id != generated
                        && (id != launcher || !package_removed)
                        && resolved_handler(id)
                }),
                _ => false,
            };
        let selection_only = explicit_only || quoted_fallback;
        // GIO can reach a saved backup while XDG sees an empty or
        // stale result. A failed query is not evidence of either.
        let missing_backup = matches!(
            action,
            Registration::Selected {
                shared_fallback: true,
                ..
            }
        ) && default.is_ok();
        // A nested command can still serve this slot without the direct
        // file. Keep it when GIO has no working URI receiver to displace.
        let shared = !removed
            && ((cached && advertises)
                || (!installed
                    && prior_order.first() == Some(&generated)
                    && current
                        .as_ref()
                        .is_none_or(|info| !gio_accepts_uri(info) && selected_route())));
        let mut defer = selection_only && !installed && !shared;
        let mut record_only = false;
        let (exec, write_launcher) = if installed {
            if !owns_entry(&generated, Some(&file), command.as_deref().map(OsStr::new))? {
                return Ok(());
            }
            let named = entry
                .value("Desktop Entry", "Name")
                .is_ok_and(|value| value.as_str() == product);
            let stock = named && entry.boolean("Desktop Entry", "NoDisplay").unwrap_or(false);
            // Generic xdg-mime scans desktop files for the literal "type;" when
            // no cache answers. Withdraw our declaration too. Only a withdrawal
            // we recorded can be undone when the user clears the removal.
            let withdraw = removed && advertises;
            // A later database rebuild can put this declaration ahead of an
            // implicit router. Keep the marker until both resolvers can safely
            // discover the launcher again, even across application restarts.
            let withdrawn = declared.is_some()
                && entry
                    .value("Desktop Entry", WITHDRAWN)
                    .is_ok_and(|value| value.as_str() == mime);
            // AOT could create the common launcher first. Its name permits
            // ordinary association cleanup only, never command replacement.
            let shared_test = profile.is_none()
                && (withdraw || withdrawn)
                && !named
                && legacy_test_target(
                    &file,
                    name,
                    "OpenClaw-Tauri AOT",
                    "x-scheme-handler/openclaw-aot",
                )
                .is_some();
            let association = (named || registered.is_some() || shared_test)
                && entry.string("Desktop Entry", "Type")?.as_str() == "Application"
                && !entry.boolean("Desktop Entry", "Hidden").unwrap_or(false);
            defer = selection_only && (withdraw || (withdrawn && !advertises));
            // GIO alone may have selected this ID only for the current
            // desktop. A conflicting XDG choice still needs its own route.
            let restore = withdrawn && !removed && !defer && (!keep || shared_router);
            // Removal names the desktop ID. Even a renamed image or a wrapper
            // reappears on reindex if its launcher still advertises the scheme.
            // Only command repair below needs to identify the executable.
            let changed = (withdraw || restore) && association;
            if changed {
                if withdraw {
                    // Updating the key in place preserves other types and the
                    // position of a legacy Exec appended by Tauri.
                    let remaining = types
                        .split(';')
                        .filter(|value| *value != mime)
                        .collect::<Vec<_>>()
                        .join(";");
                    entry.set_value("Desktop Entry", "MimeType", &remaining);
                    entry.set_string("Desktop Entry", WITHDRAWN, &mime);
                } else {
                    entry.remove_key("Desktop Entry", WITHDRAWN)?;
                    if !advertises {
                        // The legacy format must stay recognizable until the
                        // command and its registration are upgraded together.
                        if registered.is_none() && types.is_empty() {
                            entry.set_value("Desktop Entry", "MimeType", &mime);
                        } else {
                            entry.set_value(
                                "Desktop Entry",
                                "MimeType",
                                &format!("{mime};{types}"),
                            );
                        }
                    }
                }
            }
            // GIO can still launch an opted-out handler from a stale cache.
            // An edited Exec blocks command repair, not index maintenance.
            let inactive = removed
                || !entry.has_key("Desktop Entry", "MimeType")?
                || !entry
                    .string_list("Desktop Entry", "MimeType")?
                    .iter()
                    .any(|value| value.as_str() == mime);
            let clear_slot = inactive && cached && (registered.is_some() || named || shared_test);
            cached &= !clear_slot;
            // A per-desktop choice can still launch a withdrawn image.
            let track = !inactive || defer || (preserve_discovery && withdrawn && types.is_empty());
            // Neither resolver has to select a backup during its upgrade.
            // Record a verified in-place launch without rewriting its Exec.
            let named_backup = matches!(action, Registration::RepairCommand { named_backup: true });
            let repair = track
                && stock
                && (!preserve_discovery || appimage.is_some() || command_only)
                && !custom_launch(&entry)?
                && command.as_deref().is_some_and(|command| {
                    let Some(previous) =
                        generated_target(command, registered.as_deref(), name, product, target)
                    else {
                        return false;
                    };
                    // A menu or defaults.list can mask any cached fallback.
                    // Never trade a runnable unquoted command for a quoted one
                    // while the previous installation is still available.
                    if needs_quotes
                        && !command.starts_with('"')
                        && previous != target
                        && glib::find_program_in_path(&previous).is_some()
                    {
                        return false;
                    }
                    // Keep a withdrawn command intact. An active desktop
                    // choice still needs a form generic xdg-mime can run.
                    record_only = previous == target && (preserve_discovery || inactive);
                    if keep {
                        let eligible = match registered.as_deref() {
                            // A failed query can also request command repair.
                            // Only a saved backup permits adoption in place.
                            None if command_only && appimage.is_none() => {
                                previous == Path::new(PACKAGED_EXECUTABLE)
                                    || previous == target && named_backup
                            }
                            None => previous == target,
                            Some(saved) if matches_record(command, &previous, saved) => {
                                // A live backup still needs the version checks below.
                                previous == target
                                    || !previous.exists()
                                    || (cached && advertises && appimage.is_some())
                            }
                            Some(saved) => {
                                // Tauri appends the package command on rollback.
                                // Recover only the same recorded image after removal.
                                offer
                                    && previous == Path::new(PACKAGED_EXECUTABLE)
                                    && !previous.exists()
                                    && exec.as_deref() == Some(saved)
                            }
                        };
                        if !eligible {
                            return false;
                        }
                    }
                    defer |= selection_only
                        && !shared
                        && glib::find_program_in_path(&previous).is_none();
                    can_repair_target(&entry, &previous, target, product, &mime, image_version)
                });
            let exec = exec.filter(|_| repair);
            // Resolve all candidates before even a MIME-only write. A
            // wrapper can become eligible again when a system router goes away.
            let position = if track && association && !selection_only && exec.is_none() {
                let append = !cached
                    && ((restore && shared_router)
                        || matches!(action, Registration::Repair | Registration::BehindBackup)
                        || offer);
                let front = recover_xdg || missing_backup;
                ((front || append) && (restore || installed_handler(&generated)))
                    .then_some(if front { 0 } else { usize::MAX })
            } else {
                None
            };
            save = changed;
            if clear_slot {
                placement = Some((None, clear()));
            }
            if !track {
                return Ok(());
            }
            if position.is_some() {
                placement = Some((position, adjustment));
            }
            let Some(exec) = exec else {
                return Ok(());
            };
            // Switching away and back with Tauri can leave the original command
            // last. Restore our order so a later in-place edit stays user-owned.
            let restore_order = registered.is_some() && exec_is_last(&entry);
            if restore_order {
                entry.remove_key("Desktop Entry", REGISTERED_EXEC)?;
                if image_version.is_some() {
                    entry.remove_key("Desktop Entry", IMAGE_VERSION)?;
                }
            }
            let write = registered.as_deref() != Some(exec.as_str())
                || (!preserve_discovery && !selection_only && !gio_only && types == mime)
                || restore_order
                || (!record_only && command.as_deref() != Some(exec.as_str()))
                || entry.value("Desktop Entry", IMAGE_VERSION).ok().as_deref() != image_version;
            (exec, write)
        } else {
            let Some(exec) = exec else {
                return Ok(());
            };
            if !owns_entry(&generated, Some(&file), None)? {
                return Ok(());
            }
            entry.set_string("Desktop Entry", "Type", "Application");
            entry.set_string("Desktop Entry", "Name", product);
            entry.set_boolean("Desktop Entry", "NoDisplay", true);
            entry.set_boolean("Desktop Entry", "Terminal", false);
            (exec, true)
        };
        if write_launcher {
            if defer {
                // GIO will follow a stale slot as soon as the target
                // reappears, even without a MimeType declaration.
                if cached {
                    clear_first = Some(clear());
                }
                entry.set_value("Desktop Entry", "MimeType", "");
                entry.set_string("Desktop Entry", WITHDRAWN, &mime);
            } else if gio_only {
                entry.set_value("Desktop Entry", "MimeType", &mime);
            } else if !installed || (!selection_only && !preserve_discovery) {
                // The generic cacheless scan needs a literal trailing delimiter.
                entry.set_value("Desktop Entry", "MimeType", &format!("{mime};"));
            }
            if !record_only {
                entry.set_string("Desktop Entry", "Exec", &exec);
                planned.set(Some(generic_delivery(
                    &entry.to_data(),
                    RouteCheck::Candidate,
                )));
            }
            entry.set_string("Desktop Entry", REGISTERED_EXEC, &exec);
            if let Some(version) = image_version {
                entry.set_string("Desktop Entry", IMAGE_VERSION, version);
            }
            save = true;
        }
        // Once the router leads, reusing the old bare package's position
        // would put the quoted command back in front of it.
        let quoted = if record_only {
            was_quoted
        } else {
            exec.starts_with('"')
        };
        if !evict_package
            && quoted
            && (command_only || matches!(action, Registration::Selected { .. }))
        {
            if let Some(route) = follow_router() {
                placement = Some(route);
                return Ok(());
            }
        }
        if removed || preserve_discovery || selection_only {
            return Ok(());
        }
        if offer {
            if !cached {
                placement = Some((Some(usize::MAX), adjustment));
            }
            return Ok(());
        }
        if let Registration::Selected { promote_quoted, .. } = action {
            // Index a returning backup only after the launcher is usable and
            // only ahead of a confirmed stale slot or into an empty index.
            if missing_backup
                || (promote_quoted
                    && exec.starts_with('"')
                    && prior_order.first() != Some(&generated))
            {
                placement = Some((Some(0), adjustment));
            }
            return Ok(());
        }
        // A directory rebuild drops system-only fallbacks from other schemes.
        // Edit just our row, leaving earlier routers ahead of a broken package.
        let position = if recover_xdg || gio_only {
            Some(0)
        } else if drops_url {
            cached_before(&prior_order, &launcher, &generated)
                .filter(|index| *index == 0 || current_id.as_deref() == Some(launcher.as_str()))
        } else {
            None
        };
        if let Some(index) = position.or((!cached).then_some(usize::MAX)) {
            placement = Some((Some(index), adjustment));
        }
        Ok(())
    })();
    // Resolve both routes before writing. A failed save leaves the old
    // command on disk, so only commit the planned route after that save.
    let repaired = evict_package.then(|| withdraw(false));
    let mut package_change = if evict_package && planned.take().is_some() {
        Some(withdraw(false))
    } else {
        repaired
    };
    let generated_result = (|| -> Result<(), Box<dyn std::error::Error>> {
        if let Some(change) = clear_first {
            update(&generated, None, change)?;
        }
        prepared?;
        if save {
            begin_write()?;
            if !installed {
                std::fs::create_dir_all(&applications)?;
            }
            entry.save_to_file(&file)?;
            package_change = repaired;
        }
        if let Some((position, change)) = placement {
            update(&generated, position, change)?;
        }
        Ok(())
    })();
    // A malformed or read-only generated launcher must not cancel
    // the independent withdrawal. Match the original order in both edits.
    let write_package = || {
        if matches!(action, Registration::IndexPackage) {
            update(&launcher, Some(0), None)
        } else if let Some(change) = package_change {
            update(&launcher, None, Some(change))
        } else {
            Ok(())
        }
    };
    generated_result.and(write_package())
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) enum DeepLinkRoute {
    Dashboard,
    Review(ClawHubReview),
    FocusOnly,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) struct ClawHubReview {
    kind: ReviewKind,
    name: String,
}

#[derive(Clone, Debug, Eq, PartialEq)]
enum ReviewKind {
    Plugin,
    Skill,
    Template,
}

impl ClawHubReview {
    pub(crate) fn dashboard_url(&self, base: &Url) -> Url {
        // Validation leaves only encodeURIComponent-safe bytes plus @ and /.
        let encoded = self.name.replace('@', "%40").replace('/', "%2F");
        let (path, query) = match self.kind {
            ReviewKind::Plugin => (
                format!(
                    "plugins/ch_{}",
                    URL_SAFE_NO_PAD.encode(self.name.as_bytes())
                ),
                None,
            ),
            ReviewKind::Skill => ("skills".to_string(), Some(format!("clawhub={encoded}"))),
            ReviewKind::Template => (format!("templates/packages/{encoded}"), None),
        };
        let mut url = base.clone();
        url.set_path(&format!("{}/{path}", base.path().trim_end_matches('/')));
        url.set_query(query.as_deref());
        // The selected Gateway owns this fragment (for example CLI #token
        // bootstrap). External fragments were rejected before creating review.
        url
    }
}

pub(crate) fn route(url: &Url, scheme: &str) -> DeepLinkRoute {
    if url.scheme() != scheme {
        return DeepLinkRoute::FocusOnly;
    }
    // Preserve the existing dashboard contract, including its ignored path/query.
    if url.host_str() == Some("dashboard") {
        return DeepLinkRoute::Dashboard;
    }
    let kind = match url.host_str() {
        Some(host) if host.eq_ignore_ascii_case("plugins") => ReviewKind::Plugin,
        Some(host) if host.eq_ignore_ascii_case("skills") => ReviewKind::Skill,
        Some(host) if host.eq_ignore_ascii_case("templates") => ReviewKind::Template,
        _ => return DeepLinkRoute::FocusOnly,
    };
    // DeepLinkExt supplies parsed URLs: raw dot-segment spellings and empty
    // userinfo have already been normalized away. Checks apply to that URL;
    // traversal in the package identity is always rejected below.
    if url.path() != "/install"
        || !url.username().is_empty()
        || url.password().is_some()
        || url.port().is_some()
        || url.fragment().is_some()
        || url.query().is_none_or(|query| query.contains('&'))
    {
        return DeepLinkRoute::FocusOnly;
    }
    let mut query = url.query_pairs();
    let Some((key, name)) = query.next() else {
        return DeepLinkRoute::FocusOnly;
    };
    if key != "name" || query.next().is_some() || !valid_package_name(&name) {
        return DeepLinkRoute::FocusOnly;
    }
    DeepLinkRoute::Review(ClawHubReview {
        kind,
        name: name.into_owned(),
    })
}

fn valid_package_name(name: &str) -> bool {
    // ^(?:@[a-z0-9][a-z0-9._-]*/)?[a-z0-9][a-z0-9._-]*$, at most 214 UTF-8 bytes.
    fn component(value: &str) -> bool {
        let mut bytes = value.bytes();
        bytes
            .next()
            .is_some_and(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit())
            && bytes.all(|byte| {
                byte.is_ascii_lowercase() || byte.is_ascii_digit() || b"._-".contains(&byte)
            })
    }
    if name.len() > 214 {
        return false;
    }
    if let Some(scoped) = name.strip_prefix('@') {
        scoped
            .split_once('/')
            .is_some_and(|(owner, slug)| component(owner) && component(slug))
    } else {
        component(name)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(target_os = "linux")]
    #[test]
    fn hand_test_build_has_its_own_launcher_for_the_same_binary_name() {
        let binary = OsStr::new("openclaw-desktop");
        assert_eq!(handler_id(binary, None), "openclaw-desktop-handler.desktop");
        assert_eq!(
            handler_id(binary, Some("aot-test")),
            "openclaw-desktop-aot-test-handler.desktop"
        );
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn offline_legacy_first_choice_allows_an_ordered_list_of_backups() {
        let old = LegacyProfile {
            id: "shared.desktop".into(),
            offline: true,
            live: false,
            removal: None,
        };
        let recover = |list: &str, legacy| {
            let entry = KeyFile::new();
            let mime = "x-scheme-handler/openclaw-aot";
            entry.set_value(DEFAULTS, mime, list);
            let ids = entry.string_list(DEFAULTS, mime).unwrap();
            missing_default(&ids, "package.desktop", &PackageLauncher::Missing, legacy)
        };
        let ordered = "shared.desktop;backup.desktop;other.desktop;";
        assert!(recover(ordered, Some(&old)));
        assert!(!recover(ordered, None));
        assert!(!recover("backup.desktop;shared.desktop;", Some(&old)));
        assert!(recover("package.desktop;", None));
        assert!(!recover("package.desktop;backup.desktop;", Some(&old)));
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn isolated_selection_takes_precedence_over_a_legacy_removal() {
        let mut legacy = LegacyProfile {
            id: "shared.desktop".into(),
            offline: false,
            live: true,
            removal: None,
        };
        let mime = "x-scheme-handler/openclaw-aot";
        let entry = KeyFile::new();
        entry.set_value("Removed Associations", mime, "shared.desktop;");
        legacy.observe(&entry, mime, "test.desktop", true);
        assert_eq!(legacy.removal, Some(true));
        assert!(legacy.leads("shared.desktop", &["shared.desktop".into()]));
        assert!(!legacy.leads("shared.desktop", &["other.desktop".into()]));
        entry.set_value("Added Associations", mime, "shared.desktop;");
        legacy.removal = None;
        legacy.observe(&entry, mime, "test.desktop", true);
        assert_eq!(legacy.removal, Some(false));
        entry.remove_key("Added Associations", mime).unwrap();
        for group in [DEFAULTS, "Added Associations"] {
            let isolated = KeyFile::new();
            isolated.set_value(group, mime, "test.desktop;");
            for order in [[&entry, &isolated], [&isolated, &entry]] {
                legacy.removal = None;
                for file in order {
                    legacy.observe(file, mime, "test.desktop", true);
                }
                assert_eq!(legacy.removal, Some(false));
            }
            isolated.set_value("Removed Associations", mime, "shared.desktop;");
            legacy.removal = None;
            legacy.observe(&isolated, mime, "test.desktop", true);
            assert_eq!(legacy.removal, Some(false));
        }
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn legacy_test_choice_requires_an_unmodified_tauri_launcher() {
        let root = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        std::fs::create_dir(&root).unwrap();
        let program = root.join("openclaw-desktop");
        let launcher = root.join("openclaw-desktop-handler.desktop");
        let mime = "x-scheme-handler/openclaw-aot";
        let product = "OpenClaw-Tauri AOT";
        let inspect = |entry: &str| {
            std::fs::write(&launcher, entry).unwrap();
            legacy_test_target(&launcher, program.file_name().unwrap(), product, mime).is_some()
        };
        let single = format!(
            "[Desktop Entry]\nType=Application\nName={product}\nExec=\"{}\" %u\nTerminal=false\nMimeType={mime}\nNoDisplay=true\n",
            program.display()
        );
        assert!(inspect(&single));
        let normal = "x-scheme-handler/openclaw";
        let shared = single
            .replace(mime, &format!("{mime};{normal};"))
            .replace(product, "OpenClaw");
        assert!(inspect(&shared));
        let withdrawn = shared.replace(
            &format!("{mime};{normal};"),
            &format!("{mime};\n{WITHDRAWN}={normal}"),
        );
        assert!(inspect(&withdrawn));
        assert!(inspect(
            &withdrawn.replace("Name=OpenClaw\n", &format!("Name={product}\n"))
        ));
        assert!(!inspect(
            &withdrawn.replace(&format!("{WITHDRAWN}={normal}"), "Custom=true")
        ));
        assert!(!inspect(&format!("{withdrawn}Custom=true\n")));
        let reverse = single.replace(mime, &format!("{normal};{mime};"));
        assert!(inspect(&reverse));
        assert!(inspect(&format!("{reverse}{WITHDRAWN}={normal}\n")));
        assert!(!inspect(&format!("{reverse}{WITHDRAWN}=text/plain\n")));
        for image in ["OpenClaw.AppImage", "OpenClaw-2026.12.22-arm64.AppImage"] {
            assert!(inspect(&reverse.replace("openclaw-desktop", image)));
            assert!(!inspect(&single.replace("openclaw-desktop", image)));
        }
        assert!(!inspect(&single.replace(mime, normal)));
        assert!(!inspect(&single.replace("openclaw-desktop", "wrapper")));
        assert!(!inspect(&shared.replace(" %u", " --profile mine %u")));
        assert!(!inspect(&format!("{shared}TryExec=/missing\n")));
        assert!(!inspect(&shared.replace(normal, "text/plain")));
        std::fs::write(&program, "live").unwrap();
        assert!(inspect(&single));
        std::fs::remove_dir_all(root).unwrap();
    }

    #[cfg(target_os = "linux")]
    fn make_executable(path: &Path) {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o700)).unwrap();
    }

    #[cfg(target_os = "linux")]
    fn recorded_launcher(mime: &str) -> KeyFile {
        let entry = KeyFile::new();
        entry.set_boolean("Desktop Entry", "Terminal", false);
        entry.set_string("Desktop Entry", "MimeType", &format!("{mime};"));
        entry
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn stalled_desktop_lookup_cannot_write_after_panel_startup() {
        use std::sync::mpsc::channel;
        use std::time::Duration;

        let (release, ready) = channel();
        let (finished, worker) = channel();
        let result = run_registration(
            Instant::now() + Duration::from_millis(50),
            move |begin_write| {
                ready.recv_timeout(Duration::from_secs(5))?;
                finished.send(begin_write().is_err() && begin_write().is_err())?;
                Ok(())
            },
        );
        assert!(result.unwrap_err().to_string().contains("timed out"));
        release.send(()).unwrap();
        assert!(worker.recv_timeout(Duration::from_secs(5)).unwrap());
        run_registration(Instant::now() + Duration::from_secs(5), |begin_write| {
            begin_write()?;
            begin_write()?;
            Ok(())
        })
        .unwrap();
        run_registration(Instant::now() + Duration::from_secs(5), |_| Ok(())).unwrap();
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn cacheless_backup_uses_the_full_desktop_id_and_exact_scheme() {
        let root = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let applications = root.join("applications");
        let vendor = root.join("elsewhere");
        std::fs::create_dir_all(&vendor).unwrap();
        std::fs::create_dir(&applications).unwrap();
        std::os::unix::fs::symlink(&vendor, applications.join("vendor")).unwrap();
        let mime = "x-scheme-handler/openclaw";
        let inaccessible = root.join("unavailable");
        assert!(!backup_conflict(
            std::iter::once(inaccessible.clone()),
            mime,
            &[]
        ));
        std::os::unix::fs::symlink(&inaccessible, &inaccessible).unwrap();
        assert!(backup_conflict(std::iter::once(inaccessible), mime, &[]));
        let inspect = || {
            declared_backup(std::iter::once(applications.clone()), mime, |id| {
                id != "vendor-primary.desktop"
            })
            .unwrap()
        };
        let declaration = format!("[Desktop Entry]\nType=Application\nName=Backup\nExec=/missing %u\nMimeType=text/plain;{mime};\n");
        std::fs::write(vendor.join("primary.desktop"), &declaration).unwrap();
        std::fs::write(vendor.join("backup.desktop.old"), &declaration).unwrap();
        std::fs::write(vendor.join(".old.desktop"), &declaration).unwrap();
        std::fs::create_dir(vendor.join(".backup")).unwrap();
        std::fs::write(vendor.join(".backup/old.desktop"), &declaration).unwrap();
        let backup = vendor.join("backup.desktop");
        let generic = declaration.replace("Exec=/missing", "TryExec=/missing\nExec=/usr/bin/echo");
        std::fs::write(&backup, format!("{generic}invalid line\n")).unwrap();
        let works = |id| {
            generic_command(&applications, id, RouteCheck::Selected).unwrap()
                == Some(UriDelivery::Explicit)
        };
        assert!(works("vendor-backup.desktop"));
        let nested = |id| nested_launcher(std::iter::once(applications.clone()), id).unwrap();
        assert!(nested("backup.desktop"));
        assert!(!nested("vendor-backup.desktop"));
        {
            use std::os::unix::fs::PermissionsExt;

            let hidden = vendor.join("hidden");
            std::fs::create_dir(&hidden).unwrap();
            std::fs::write(hidden.join("backup.desktop"), &declaration).unwrap();
            std::fs::set_permissions(&hidden, std::fs::Permissions::from_mode(0o100)).unwrap();
            assert!(nested("hidden-backup.desktop"));
            assert!(!nested("hidden-deleted.desktop"));
            std::fs::set_permissions(&hidden, std::fs::Permissions::from_mode(0o700)).unwrap();
            std::fs::remove_dir_all(&hidden).unwrap();
        }
        assert!(!works("../elsewhere/backup.desktop"));
        assert!(!works("..-backup.desktop"));
        std::fs::write(
            &backup,
            generic.replace("/usr/bin/echo", "\"/usr/bin/echo\""),
        )
        .unwrap();
        assert!(!works("vendor-backup.desktop"));
        assert!(generic_program("[Desktop Action Edit]\nExec=/usr/bin/echo").is_none());
        let offline = uuid::Uuid::new_v4();
        for (field, expected) in [
            ("%u", UriDelivery::Offline),
            ("", UriDelivery::Offline),
            ("%f", UriDelivery::OfflineFile),
            ("%c", UriDelivery::Missing),
        ] {
            let entry = format!("[Desktop Entry]\nExec={offline} {field}");
            assert_eq!(generic_delivery(&entry, RouteCheck::Selected), expected);
        }
        let quoted = format!("[Desktop Entry]\nExec=\"{offline} image\" %u");
        assert_eq!(
            generic_delivery(&quoted, RouteCheck::Selected),
            UriDelivery::Missing
        );
        for (args, accepts) in [
            ("", UriDelivery::BothOpeners),
            ("--window", UriDelivery::BothOpeners),
            ("%i %U", UriDelivery::Explicit),
            ("%u %c", UriDelivery::Explicit),
            ("%i", UriDelivery::ProgramOnly),
            ("%c", UriDelivery::ProgramOnly),
            ("%f", UriDelivery::OneOpener),
            ("%F %u", UriDelivery::OneOpener),
        ] {
            let entry = format!("[Desktop Entry]\nExec=router {args}");
            assert_eq!(generic_program(&entry), Some(("router", accepts)));
        }
        std::fs::write(&backup, declaration.replace(mime, &format!("{mime}-aot"))).unwrap();
        std::os::unix::fs::symlink(&applications, vendor.join("loop")).unwrap();
        assert!(!inspect());
        std::fs::write(&backup, declaration.replace(&format!("{mime};"), mime)).unwrap();
        assert!(!inspect());
        let no_command = declaration.replace("Exec=/missing %u\n", "");
        std::fs::write(&backup, format!("{declaration}invalid line\n")).unwrap();
        assert!(inspect());
        std::fs::write(&backup, format!("invalid line\n{no_command}")).unwrap();
        assert!(!inspect());
        std::fs::write(&backup, &no_command).unwrap();
        assert!(!inspect());
        for filename in ["mimeinfo.cache", "xfce-mimeinfo.cache"] {
            let index = applications.join(filename);
            std::fs::write(
                &index,
                format!("[MIME Cache]\n{mime}=vendor-primary.desktop;\n"),
            )
            .unwrap();
            assert!(!inspect());
            std::fs::write(&index, format!("[MIME Cache]\n{mime}=backup.desktop;\n")).unwrap();
            assert!(inspect());
            std::fs::remove_file(index).unwrap();
        }
        std::fs::write(&backup, format!("{no_command}DBusActivatable=true\n")).unwrap();
        assert!(inspect());
        std::fs::write(&backup, &declaration).unwrap();
        assert!(inspect());
        std::fs::File::create(&backup)
            .unwrap()
            .set_len(1024 * 1024 + 1)
            .unwrap();
        assert!(inspect());
        std::fs::remove_dir_all(root).unwrap();
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn first_user_index_preserves_an_unshadowed_system_backup() {
        let root = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let user = root.join("user");
        let system = root.join("system");
        for dir in [&user, &system] {
            std::fs::create_dir_all(dir).unwrap();
        }
        let mime = "x-scheme-handler/openclaw-aot";
        let backup = "backup.desktop";
        let isolated = "isolated.desktop";
        let file = system.join("mimeinfo.cache");
        let contents = format!("[MIME Cache]\n{mime}={backup};\n");
        let desktop = format!(
            "[Desktop Entry]\nType=Application\nName=Backup\nExec=/offline %u\nMimeType={mime};\n"
        );
        let named = || {
            named_backup(
                [user.clone(), system.clone()].into_iter(),
                mime,
                backup,
                true,
                "",
                ["legacy.desktop", isolated],
            )
        };
        std::fs::write(&file, &contents).unwrap();
        assert!(!named());
        std::fs::write(system.join(backup), &desktop).unwrap();
        assert!(named());
        std::fs::write(user.join(backup), &desktop).unwrap();
        assert!(!named());
        std::fs::remove_file(system.join(backup)).unwrap();
        assert!(named());
        std::fs::rename(user.join(backup), system.join(backup)).unwrap();
        std::fs::write(
            &file,
            contents.replace(backup, "other.desktop;backup.desktop"),
        )
        .unwrap();
        assert!(!named());
        let high = user.join("defaults.list");
        std::fs::write(&high, format!("[{DEFAULTS}]\n{mime}={backup};\n")).unwrap();
        assert!(named());
        std::fs::remove_file(high).unwrap();
        std::fs::write(&file, &contents).unwrap();
        let vendor = system.join("vendor");
        std::fs::create_dir(&vendor).unwrap();
        std::fs::write(vendor.join(backup), &desktop).unwrap();
        let nested = "vendor-backup.desktop";
        let check = |prefix: &str| {
            named_backup(
                [user.clone(), system.clone()].into_iter(),
                mime,
                nested,
                true,
                prefix,
                ["legacy.desktop", isolated],
            )
        };
        std::fs::write(
            system.join("xfce-mimeinfo.cache"),
            contents.replace(backup, nested),
        )
        .unwrap();
        // The plain session can return to its own offline command.
        assert!(!check("xfce-"));
        // xdg-open retries the plain filename recursively, even though
        // the desktop ID GIO derives from that path has a vendor prefix.
        std::fs::write(&file, contents.replace(backup, "router.desktop")).unwrap();
        std::fs::write(vendor.join("router.desktop"), &desktop).unwrap();
        assert!(!check("xfce-"));
        std::fs::remove_file(vendor.join("router.desktop")).unwrap();
        assert!(check("xfce-"));
        std::fs::remove_file(&file).unwrap();
        assert!(!check("xfce-"));
        std::fs::rename(system.join(backup), user.join("legacy.desktop")).unwrap();
        assert!(check("xfce-"));
        std::fs::rename(user.join("legacy.desktop"), system.join(backup)).unwrap();
        std::fs::write(&file, &contents).unwrap();
        assert!(!check(""));
        assert!(!check("../"));
        let defaults = system.join("defaults.list");
        std::fs::write(&defaults, format!("[{DEFAULTS}]\n{mime} ={nested};\n")).unwrap();
        assert!(!check("xfce-"));
        let entry = menu_leader(&system, "", mime).unwrap();
        assert_eq!(entry.id, backup);
        assert!(!entry.explicit);
        std::fs::write(&defaults, format!("[{DEFAULTS}]\n{mime}={nested};\n")).unwrap();
        assert!(menu_leader(&system, "", mime).unwrap().explicit);
        assert!(check(""));
        std::fs::remove_file(defaults).unwrap();
        let conflict = || {
            menu_conflict([user.clone(), system.clone()].into_iter(), mime, |entry| {
                entry.id != backup
            })
            .unwrap()
        };
        assert!(conflict());
        let first = user.join("xfce-mimeinfo.cache");
        std::fs::write(&first, &contents).unwrap();
        assert!(!conflict());
        std::fs::remove_file(first).unwrap();
        let first = user.join("mimeinfo.cache");
        std::fs::write(&first, &contents).unwrap();
        std::fs::write(
            system.join("kde-defaults.list"),
            format!("[{DEFAULTS}]\n{mime}={nested};\n"),
        )
        .unwrap();
        assert!(!conflict());
        std::fs::remove_file(first).unwrap();
        let router = desktop.replace("Exec=/offline", "TryExec=/offline\nExec=/usr/bin/true");
        std::fs::write(system.join(backup), router).unwrap();
        assert!(!check("xfce-"));
        std::fs::write(system.join(backup), &desktop).unwrap();
        std::fs::write(system.join(nested), &desktop).unwrap();
        assert!(!check("xfce-"));
        let choice = named().then_some(backup);
        update_cached_handler(
            &user.join("mimeinfo.cache"),
            mime,
            isolated,
            Some(usize::MAX),
            choice.map(CacheAdjustment::Preserve),
            Instant::now(),
        )
        .unwrap();
        assert_eq!(cached_handlers(&user, mime).unwrap(), [backup, isolated]);
        assert_eq!(std::fs::read_to_string(file).unwrap(), contents);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn cache_fallback_preserves_other_handlers_and_rejects_invalid_input() {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        std::fs::create_dir(&dir).unwrap();
        let file = dir.join("mimeinfo.cache");
        let mime = "x-scheme-handler/openclaw";
        let id = "current.desktop";
        let update = |advertised: bool| {
            update_cached_handler(
                &file,
                mime,
                id,
                advertised.then_some(0),
                None,
                Instant::now(),
            )
        };
        update(true).unwrap();
        assert_eq!(cache_position(&dir, mime, id), Some(0));
        update(false).unwrap();
        assert_eq!(cache_position(&dir, mime, id), None);
        let hidden = Some(CacheAdjustment::Route {
            order: &[],
            skip: 0,
            leader: None,
            key: CacheKey::GioOnly,
        });
        update_cached_handler(&file, mime, id, Some(0), hidden, Instant::now()).unwrap();
        assert_eq!(cache_position(&dir, mime, id), Some(0));
        assert!(std::fs::read_to_string(&file)
            .unwrap()
            .contains(&format!("{mime} ={id};")));
        update(false).unwrap();

        let backup = "backup.desktop";
        let path = dir.join(backup);
        let desktop =
            format!("[Desktop Entry]\nType=Application\nExec=/offline %u\nMimeType={mime};\n");
        std::fs::write(&path, &desktop).unwrap();
        let named = |mime: &str, id: &str| {
            named_backup(
                std::iter::once(dir.clone()),
                mime,
                id,
                false,
                "",
                ["legacy.desktop", "current.desktop"],
            )
        };
        assert!(named(mime, backup));
        let router = dir.join("router.desktop");
        std::fs::write(&router, &desktop).unwrap();
        assert!(!named(mime, backup));
        std::fs::remove_file(router).unwrap();
        assert!(!named("text/plain", backup));
        assert!(!named(mime, "../backup.desktop"));
        std::fs::write(&path, format!("{desktop}Hidden=true\n")).unwrap();
        assert!(!named(mime, backup));
        std::fs::remove_file(path).unwrap();
        let keep = Some(CacheAdjustment::Preserve(backup));
        update_cached_handler(&file, mime, id, Some(usize::MAX), keep, Instant::now()).unwrap();
        assert_eq!(cached_handlers(&dir, mime).unwrap(), [backup, id]);

        let other =
            format!("[MIME Cache]\ntext/plain=editor.desktop;\n{mime}=one.desktop;two.desktop;\n");
        std::fs::write(&file, &other).unwrap();
        update_cached_handler(&file, mime, id, Some(1), keep, Instant::now()).unwrap();
        let cache = cached_handlers(&dir, mime).unwrap();
        assert_eq!(cached_before(&cache, id, "two.desktop"), Some(1));
        assert_eq!(cached_before(&cache, id, "one.desktop"), None);
        assert_eq!(cached_before(&cache, id, "unlisted.desktop"), Some(1));
        assert_eq!(cached_before(&cache, id, id), None);
        update(true).unwrap();
        assert!(std::fs::read_to_string(&file)
            .unwrap()
            .ends_with("current.desktop;one.desktop;two.desktop;\n"));
        update(false).unwrap();
        assert_eq!(std::fs::read_to_string(&file).unwrap(), other);
        let test = "x-scheme-handler/openclaw-aot";
        update_cached_handler(
            &file,
            test,
            "test.desktop",
            Some(usize::MAX),
            keep,
            Instant::now(),
        )
        .unwrap();
        update(true).unwrap();
        assert_eq!(
            cached_handlers(&dir, test).unwrap(),
            [backup, "test.desktop"]
        );
        assert_eq!(
            cached_handlers(&dir, mime).unwrap(),
            [id, "one.desktop", "two.desktop"]
        );
        let sibling = format!("# keep\r\n{test} =missing.desktop;\r\n[Other]\n{mime}=keep;\n");
        let contents = format!("[MIME Cache]\n{mime} =old.desktop;\n{sibling}");
        std::fs::write(&file, &contents).unwrap();
        update(true).unwrap();
        assert_eq!(
            std::fs::read_to_string(&file).unwrap(),
            contents.replace("=old.desktop;", "=current.desktop;old.desktop;")
        );
        update(false).unwrap();
        assert_eq!(std::fs::read_to_string(&file).unwrap(), contents);
        std::fs::write(&file, format!("[MIME Cache]\n{mime}=one;\n{mime}=two;\n")).unwrap();
        assert!(update(true).is_err());
        std::fs::remove_file(&file).unwrap();
        let start = std::sync::Barrier::new(2);
        std::thread::scope(|group| {
            for (key, name) in [(mime, id), (test, "test.desktop")] {
                let (file, start) = (&file, &start);
                group.spawn(move || {
                    start.wait();
                    let deadline = Instant::now() + std::time::Duration::from_secs(5);
                    update_cached_handler(file, key, name, Some(0), None, deadline).unwrap();
                });
            }
        });
        assert_eq!(cached_handlers(&dir, mime).unwrap(), [id]);
        assert_eq!(cached_handlers(&dir, test).unwrap(), ["test.desktop"]);
        let lock = dir.join(".openclaw-mimeinfo.lock");
        let held = lock_cache(&file, Instant::now()).unwrap();
        let inherited = held.0.try_clone().unwrap();
        assert!(matches!(
            update(false)
                .unwrap_err()
                .downcast_ref::<std::fs::TryLockError>(),
            Some(std::fs::TryLockError::WouldBlock)
        ));
        assert_eq!(cached_handlers(&dir, mime).unwrap(), [id]);
        drop(held);
        update(false).unwrap();
        assert_eq!(cache_position(&dir, mime, id), None);
        drop(inherited);
        std::fs::write(&file, "invalid").unwrap();
        assert!(update(true).is_err());
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "invalid");
        std::fs::write(&file, &contents).unwrap();
        std::fs::remove_file(&lock).unwrap();
        std::os::unix::fs::symlink(&file, &lock).unwrap();
        assert!(update(true).is_err());
        assert!(lock.is_symlink());
        assert_eq!(std::fs::read_to_string(&file).unwrap(), contents);
        std::fs::remove_file(lock).unwrap();
        std::fs::remove_file(file).unwrap();
        std::fs::remove_dir(dir).unwrap();
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn live_images_only_move_forward_even_after_an_in_place_update_or_rename() {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let image = dir.join("OpenClaw-2026.12.23-amd64.AppImage");
        let renamed = dir.join("OpenClaw.AppImage");
        let entry = KeyFile::new();
        let mime = "x-scheme-handler/openclaw";
        entry.set_boolean("Desktop Entry", "Terminal", false);
        entry.set_string("Desktop Entry", "MimeType", mime);
        let target = dir.join("New.AppImage");
        let repair = |file: &Path, version| {
            can_repair_target(&entry, file, &target, "OpenClaw", mime, version)
        };
        let upgrade = |file: &Path, version| repair(file, Some(version));
        std::fs::create_dir(&dir).unwrap();
        std::fs::write(&image, b"\x7fELF\x02\x01\x01\0\0\0\0").unwrap();
        let other_program = upgrade(&image, "2026.12.24");
        std::fs::write(&image, b"\x7fELF\x02\x01\x01\0AI\x02").unwrap();
        let disabled = upgrade(&image, "2026.12.23");
        let downgrade = upgrade(&image, "2026.12.22");
        let native_target = dir.join("openclaw-desktop");
        let rewritten = recorded_launcher(mime);
        let native_command = desktop_exec(&native_target).unwrap();
        let image_command = format!("\"{}\" %u", image.display());
        rewritten.set_string("Desktop Entry", REGISTERED_EXEC, &native_command);
        rewritten.set_string("Desktop Entry", "Exec", &image_command);
        let recover =
            || can_repair_target(&rewritten, &image, &native_target, "OpenClaw", mime, None);
        let disabled_overwrite = recover();
        make_executable(&image);
        let live_overwrite = recover();
        let product = dir.join("OpenClaw.AppImage");
        std::fs::write(&product, b"\x7fELF\x02\x01\x01\0AI\x02").unwrap();
        let product_command = format!("\"{}\" %u", product.display());
        rewritten.set_string("Desktop Entry", "Exec", &product_command);
        let restore =
            || can_repair_target(&rewritten, &product, &native_target, "OpenClaw", mime, None);
        let disabled_product = restore();
        make_executable(&product);
        let live_product = restore();
        std::fs::remove_file(&product).unwrap();
        let versions = ["2026.12.22", "2026.12.23", "2026.12.23-1", "2026.12.24"];
        let native = repair(&image, None);
        let named = versions.map(|v| upgrade(&image, v));
        entry.set_string("Desktop Entry", IMAGE_VERSION, "2026.12.23-1");
        let updated = versions.map(|v| upgrade(&image, v));
        std::fs::rename(&image, &renamed).unwrap();
        let moved = versions.map(|v| upgrade(&renamed, v));
        entry.set_string("Desktop Entry", IMAGE_VERSION, "0.1.0");
        let live_local = upgrade(&renamed, "0.1.0");
        std::fs::remove_file(&renamed).unwrap();
        assert!(!live_local);
        assert!(!upgrade(&renamed, "0.1.0"));
        let command = desktop_exec(&renamed).unwrap();
        entry.set_string("Desktop Entry", "Exec", &command);
        entry.set_string("Desktop Entry", REGISTERED_EXEC, &command);
        entry.set_string("Desktop Entry", "MimeType", &format!("{mime};"));
        assert!(upgrade(&renamed, "0.1.0"));
        assert!(!upgrade(&renamed, "0.1.1"));
        assert!(!upgrade(&image, "0.1.0"));
        entry.set_string("Desktop Entry", IMAGE_VERSION, "2026.12.23-1");
        let detached = versions.map(|v| upgrade(&renamed, v));
        let native_offline = repair(&renamed, None);
        entry.set_string("Desktop Entry", IMAGE_VERSION, "unknown");
        let unknown = upgrade(&renamed, "2026.12.24");
        entry.remove_key("Desktop Entry", IMAGE_VERSION).unwrap();
        entry.remove_key("Desktop Entry", REGISTERED_EXEC).unwrap();
        entry.set_string("Desktop Entry", "MimeType", mime);
        let missing = versions.map(|v| upgrade(&image, v));
        let legacy = dir.join("OpenClaw");
        assert!(!upgrade(&legacy, "2026.12.24"));
        assert!(!repair(&legacy, None));
        std::fs::remove_dir(dir).unwrap();
        assert!(disabled && !downgrade);
        assert!(disabled_overwrite && !live_overwrite);
        assert!(disabled_product && !live_product);
        assert!(!other_program && !unknown && !native && !native_offline);
        assert_eq!(detached, [false, false, true, true]);
        assert_eq!(missing, [false; 4]);
        assert_eq!(named, [false, false, true, true]);
        assert_eq!(updated, [false, false, false, true]);
        assert_eq!(moved, updated);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn released_registrar_appends_exec_but_does_not_own_the_saved_version() {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let target = dir.join("New Copy/OpenClaw-2026.12.23-arm64.AppImage");
        let prior = dir.join("OpenClaw-2026.12.22-arm64.AppImage");
        let wrapper = dir.join("openclaw-desktop");
        let original = desktop_exec(&target).unwrap();
        let quoted = |path: &Path| format!("\"{}\" %u", path.display());
        let mime = "x-scheme-handler/openclaw";
        let entry = recorded_launcher(mime);
        let repair = |file: &Path, running| {
            can_repair_target(&entry, file, &target, "OpenClaw", mime, Some(running))
        };
        let current = "2026.12.23";
        let package = Path::new("/usr/bin/openclaw-desktop");
        let legacy = recorded_launcher(mime);
        legacy.set_string("Desktop Entry", "MimeType", mime);
        assert!(!can_repair_target(
            &legacy,
            package,
            &wrapper,
            "OpenClaw",
            mime,
            Some(current)
        ));
        let restore =
            |path, version, live| can_replace_legacy_command(path, "OpenClaw", version, live);
        assert!(restore(package, Some(current), false));
        assert!(!restore(package, Some(current), true));
        assert!(!restore(&wrapper, Some(current), false));
        assert!(restore(&prior, None, false));
        assert!(!restore(&prior, None, true));
        entry.set_string("Desktop Entry", "Exec", &quoted(&prior));
        entry.set_string("Desktop Entry", REGISTERED_EXEC, &original);
        entry.set_string("Desktop Entry", IMAGE_VERSION, current);
        assert!(!exec_is_last(&entry));
        entry.set_string("Desktop Entry", WITHDRAWN, mime);
        assert!(!exec_is_last(&entry));
        entry.remove_key("Desktop Entry", WITHDRAWN).unwrap();
        assert!(!repair(&prior, current)); // An in-place edit, not Tauri.
        entry.remove_key("Desktop Entry", "Exec").unwrap();
        entry.set_string("Desktop Entry", "Exec", &original);
        assert!(exec_is_last(&entry));
        assert!(repair(&target, current));
        entry.set_string("Desktop Entry", "MimeType", mime);
        assert!(repair(&target, current));
        entry.set_string("Desktop Entry", "MimeType", &format!("{mime};text/plain;"));
        assert!(!repair(&target, current));
        entry.set_string("Desktop Entry", "MimeType", &format!("{mime};"));
        entry.set_string("Desktop Entry", "Exec", &quoted(&wrapper));
        assert!(!repair(&wrapper, current));
        std::fs::create_dir(&dir).unwrap();
        for name in ["OpenClaw.AppImage", "OpenClaw", "MyOpenClaw.AppImage"] {
            let renamed = dir.join(name);
            entry.set_string("Desktop Entry", "Exec", &quoted(&renamed));
            assert_eq!(repair(&renamed, current), name != "MyOpenClaw.AppImage");
            assert!(!repair(&renamed, "2026.12.22"));
            std::fs::write(&renamed, b"\x7fELF\x02\x01\x01\0AI\x02").unwrap();
            make_executable(&renamed);
            assert_eq!(repair(&renamed, current), name != "MyOpenClaw.AppImage");
            assert!(!repair(&renamed, "2026.12.22"));
            std::fs::remove_file(&renamed).unwrap();
        }
        entry.set_string("Desktop Entry", "Exec", &quoted(&prior));
        assert!(repair(&prior, current));
        assert!(!repair(&prior, "2026.12.22"));
        assert!(!repair(&prior, "0.1.0"));
        std::fs::write(&prior, b"#!/bin/sh\n").unwrap();
        let script = repair(&prior, current);
        std::fs::write(&prior, b"\x7fELF\x02\x01\x01\0AI\x02").unwrap();
        make_executable(&prior);
        let image = repair(&prior, current);
        let saved = dir.join("OpenClaw.AppImage");
        entry.set_string(
            "Desktop Entry",
            REGISTERED_EXEC,
            &desktop_exec(&saved).unwrap(),
        );
        std::fs::write(&saved, b"\x7fELF\x02\x01\x01\0AI\x02").unwrap();
        make_executable(&saved);
        let competing = repair(&prior, current);
        std::fs::remove_file(&saved).unwrap();
        let moved = repair(&prior, current);
        std::fs::remove_file(&prior).unwrap();
        std::fs::remove_dir(&dir).unwrap();
        assert!(!script && image && !competing && moved);
        entry.set_value("Desktop Entry", "MimeType", "");
        entry.set_string("Desktop Entry", WITHDRAWN, mime);
        assert!(exec_is_last(&entry) && repair(&prior, current));
        entry.remove_key("Desktop Entry", WITHDRAWN).unwrap();
        assert!(!repair(&prior, current));
        entry.set_value("Desktop Entry", "MimeType", &format!("{mime};"));
        assert!(repair(&prior, current));
        entry.set_string("Desktop Entry", IMAGE_VERSION, "2026.12.24");
        assert!(!repair(&prior, current));
        for version in [env!("CARGO_PKG_VERSION"), current] {
            let bundle = dir.join(format!("OpenClaw_{version}_aarch64.AppImage"));
            entry.set_string("Desktop Entry", IMAGE_VERSION, version);
            entry.set_string("Desktop Entry", "Exec", &quoted(&bundle));
            assert!(repair(&bundle, version));
            assert!(!can_replace_version(version, version, true));
        }
        entry.set_string("Desktop Entry", "Exec", &quoted(&prior));
        assert!(exec_is_last(&entry) && repair(&prior, current));
        entry.set_string("Desktop Entry", "MimeType", &format!("{mime};text/plain;"));
        assert!(exec_is_last(&entry) && !repair(&prior, current));
        entry.set_string("Desktop Entry", "MimeType", &format!("{mime};"));
        entry.remove_key("Desktop Entry", "Terminal").unwrap();
        assert!(exec_is_last(&entry) && !repair(&prior, current));
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn tauri_requoting_a_recorded_path_is_not_a_competing_installation() {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let binary = OsStr::new("openclaw-desktop");
        let product = "OpenClaw";
        let mime = "x-scheme-handler/openclaw";
        for (name, version) in [
            ("openclaw-desktop", None),
            ("OpenClaw-2026.12.23-arm64.AppImage", Some("2026.12.23")),
            ("custom.AppImage", Some("0.1.0")),
        ] {
            let prior = dir.join(name);
            let moved = if version.is_some() {
                "New.AppImage"
            } else {
                name
            };
            let target = dir.join("next").join(moved);
            let original = desktop_exec(&prior).unwrap();
            let command = format!("\"{}\" %u", prior.display());
            let entry = recorded_launcher(mime);
            entry.set_string("Desktop Entry", REGISTERED_EXEC, &original);
            if let Some(version) = version {
                entry.set_string("Desktop Entry", IMAGE_VERSION, version);
            }
            entry.set_string("Desktop Entry", "Exec", &command);
            let parsed = generated_target(&command, Some(&original), binary, product, &target);
            assert_eq!(parsed.as_deref(), Some(prior.as_path()));
            assert!(can_repair_target(
                &entry, &prior, &target, product, mime, version
            ));
        }
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn a_local_bundle_can_update_in_place_before_moving() {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let local = env!("CARGO_PKG_VERSION");
        let bundle = dir.join(format!("OpenClaw_{local}_aarch64.AppImage"));
        let moved = dir.join("Moved.AppImage");
        let command = desktop_exec(&bundle).unwrap();
        let mime = "x-scheme-handler/openclaw";
        let entry = recorded_launcher(mime);
        let repair = |path: &Path, version| {
            can_repair_target(&entry, &bundle, path, "OpenClaw", mime, Some(version))
        };
        entry.set_string("Desktop Entry", "Exec", &command);
        entry.set_string("Desktop Entry", IMAGE_VERSION, local);
        assert!(!repair(&moved, "2026.12.23"));
        entry.set_string("Desktop Entry", REGISTERED_EXEC, &command);
        assert!(!repair(&moved, "2026.12.23"));
        assert!(repair(&bundle, "2026.12.23"));
        entry.set_string("Desktop Entry", IMAGE_VERSION, "2026.12.23");
        assert!(repair(&moved, "2026.12.23"));
        assert!(!repair(&moved, "2026.12.22"));
        assert!(!repair(&moved, local));
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn legacy_images_need_in_place_adoption_before_an_offline_move() {
        use std::os::unix::fs::PermissionsExt;

        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let entry = KeyFile::new();
        let mime = "x-scheme-handler/openclaw";
        let local = env!("CARGO_PKG_VERSION");
        let repair = |image: &Path, target: &Path, version| {
            can_repair_target(&entry, image, target, "OpenClaw", mime, Some(version))
        };
        entry.set_string("Desktop Entry", "MimeType", mime);
        entry.set_boolean("Desktop Entry", "Terminal", false);
        for arch in ["amd64", "aarch64", "i386", "armhf"] {
            let image = dir.join(format!("OpenClaw_{local}_{arch}.AppImage"));
            assert_eq!(release_filename(&image, "OpenClaw"), Some(local));
            let target = dir.join("OpenClaw.AppImage");
            assert!(!repair(&image, &target, local));
            assert!(repair(&image, &image, local));
            assert!(!repair(&image, &target, "2026.12.23"));
            assert!(repair(&image, &image, "2026.12.23"));
            entry.remove_key("Desktop Entry", "Terminal").unwrap();
            assert!(!repair(&image, &image, "2026.12.23"));
            entry.set_boolean("Desktop Entry", "Terminal", false);
        }
        let image = dir.join("portable.AppImage");
        let target = dir.join("other/portable.AppImage");
        let command = format!("\"{}\" %u", image.display());
        entry.set_string("Desktop Entry", "Exec", &command);
        std::fs::create_dir(&dir).unwrap();
        std::fs::write(&image, b"\x7fELF\x02\x01\x01\0AI\x02").unwrap();
        let disabled = repair(&image, &target, "2026.12.23");
        make_executable(&image);
        let competing = repair(&image, &target, "2026.12.23");
        let in_place = repair(&image, &image, "2026.12.23");
        let product = dir.join("OpenClaw.AppImage");
        std::fs::rename(&image, &product).unwrap();
        let disconnected = repair(&image, &target, "2026.12.23");
        let command = format!("\"{}\" %u", product.display());
        entry.set_string("Desktop Entry", "Exec", &command);
        let runnable = repair(&product, &target, "2026.12.23");
        let same = repair(&product, &product, "2026.12.23");
        let local = repair(&product, &target, env!("CARGO_PKG_VERSION"));
        std::fs::set_permissions(&product, std::fs::Permissions::from_mode(0o600)).unwrap();
        let recover = repair(&product, &target, "2026.12.23");
        entry.remove_key("Desktop Entry", "Terminal").unwrap();
        let edited = repair(&product, &target, "2026.12.23");
        std::fs::remove_file(&product).unwrap();
        std::fs::remove_dir(dir).unwrap();
        assert!(!disabled && !competing && !disconnected && in_place);
        assert!(!runnable && same && !local && recover && !edited);
        assert!(!repair(&product, &target, "2026.12.23"));
        entry.set_boolean("Desktop Entry", "Terminal", false);
        assert!(!repair(&product, &target, "2026.12.23"));
        assert!(repair(&product, &product, "2026.12.23"));
        entry.set_string("Desktop Entry", "MimeType", "text/plain");
        assert!(!repair(&product, &target, "2026.12.23"));
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn recorded_install_kind_survives_a_move_with_the_same_basename() {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let previous = dir.join("openclaw-desktop");
        let target = dir.join("other/openclaw-desktop");
        let mime = "x-scheme-handler/openclaw";
        let legacy = KeyFile::new();
        legacy.set_string("Desktop Entry", "MimeType", mime);
        legacy.set_boolean("Desktop Entry", "Terminal", false);
        let quoted = format!("\"{}\" %u", previous.display());
        legacy.set_string("Desktop Entry", "Exec", &quoted);
        assert!(!can_repair_target(
            &legacy, &previous, &target, "OpenClaw", mime, None
        ));
        let entry = recorded_launcher(mime);
        let command = desktop_exec(&previous).unwrap();
        entry.set_string("Desktop Entry", "Exec", &command);
        entry.set_string("Desktop Entry", REGISTERED_EXEC, &command);
        let repair =
            |version| can_repair_target(&entry, &previous, &target, "OpenClaw", mime, version);
        let version = env!("CARGO_PKG_VERSION");
        assert!(repair(None));
        assert!(!repair(Some(version)));
        entry.set_string("Desktop Entry", IMAGE_VERSION, version);
        assert!(!repair(None));
        assert!(repair(Some(version)));
        entry.set_string("Desktop Entry", "MimeType", &format!("{mime};text/plain;"));
        assert!(!repair(Some(version)));
        entry.remove_key("Desktop Entry", "MimeType").unwrap();
        assert!(!can_repair_target(
            &entry,
            &previous,
            &previous,
            "OpenClaw",
            mime,
            Some(version)
        ));
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn generated_targets_exclude_custom_commands_under_the_same_desktop_id() {
        let binary = OsStr::new("openclaw-desktop");
        let current = Path::new("/apps/My custom name");
        // A real install in /opt must not turn a missing-target case into a live one.
        let missing = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        for name in [
            "openclaw-desktop",
            "OpenClaw",
            "OpenClaw-2026.12.23-amd64.AppImage",
            "OpenClaw-2026.12.23-1-arm64.AppImage",
            "OpenClaw_2026.12.23-beta.1_amd64.AppImage",
            "OpenClaw_2026.12.23_aarch64.AppImage",
            "Previous install/OpenClaw.AppImage",
            "My custom name",
        ] {
            let target = missing.join(name);
            let command = format!("\"{}\" %u", target.display());
            assert_eq!(
                generated_target(&command, None, binary, "OpenClaw", current),
                Some(target)
            );
        }
        for command in [
            "\"/opt/openclaw-desktop\" --profile mine %u",
            "\"/opt/router\" \"/opt/openclaw-desktop\" %u",
            "\"openclaw-desktop\" --profile mine %u",
            "/opt/openclaw-wrapper %u",
            "/opt/Link Router OpenClaw.AppImage %u",
            "/opt/launcher /opt/OpenClaw.AppImage %u",
            "/opt/openclaw-desktop --preview %u",
            "\"/opt/openclaw-wrapper\" %u",
            "\"/opt/LinkRouter.AppImage\" %u",
            "\"/opt/Link Router OpenClaw.AppImage\" %u",
            "\"/opt/OpenClaw-wrapper.AppImage\" %u",
            "\"/opt/OpenClaw-2fa-router.AppImage\" %u",
            "\"/opt/OpenClaw-2026.12.23-wrapper.AppImage\" %u",
            "\"/opt/openclaw-desktop\" --preview %u",
            "\"/opt/launcher\" \"/opt/OpenClaw.AppImage\" %u",
            "\"openclaw-desktop\" %u",
        ] {
            assert_eq!(
                generated_target(command, None, binary, "OpenClaw", current),
                None
            );
        }
        let image = missing.join("MyOpenClaw.AppImage");
        let registered = format!("{} %u", image.display());
        let release = missing.join("OpenClaw-2026.12.24-arm64.AppImage");
        assert_eq!(
            generated_target(&registered, None, binary, "OpenClaw", &release),
            None
        );
        assert_eq!(
            generated_target(&registered, Some(&registered), binary, "OpenClaw", &release),
            Some(image)
        );
        let wrapper = format!("{} %u", missing.join(binary).display());
        assert!(
            generated_target(&wrapper, None, binary, "OpenClaw", &missing.join(binary)).is_none()
        );
        assert_eq!(
            generated_target(&wrapper, Some(&registered), binary, "OpenClaw", &release),
            None
        );
        for directory in ["$archive", "My Files", "a\"b", "a\\b", "a`b"] {
            let target = missing.join(directory).join("OpenClaw.AppImage");
            let command = desktop_exec(&target).unwrap();
            assert_eq!(
                generated_target(&command, Some(&command), binary, "OpenClaw", current),
                Some(target)
            );
        }
    }

    #[test]
    fn package_links_select_review_not_install_authority() {
        for (kind, family) in [
            (ReviewKind::Plugin, "plugins"),
            (ReviewKind::Skill, "skills"),
            (ReviewKind::Template, "templates"),
        ] {
            let url =
                Url::parse(&format!("openclaw://{family}/install?name=example-tool")).unwrap();
            assert_eq!(
                route(&url, "openclaw"),
                DeepLinkRoute::Review(ClawHubReview {
                    kind,
                    name: "example-tool".into(),
                })
            );
        }
    }

    #[test]
    fn scoped_identity_preserves_trusted_gateway_base_and_auth_not_external_authority() {
        let base =
            Url::parse("https://gateway.example/control/?old=1#token=trusted-fixture").unwrap();
        for (family, suffix) in [
            ("plugins", "plugins/ch_QG93bmVyL3Rvb2w"),
            ("skills", "skills?clawhub=%40owner%2Ftool"),
            ("templates", "templates/packages/%40owner%2Ftool"),
        ] {
            let url =
                Url::parse(&format!("openclaw://{family}/install?name=%40owner%2Ftool")).unwrap();
            let DeepLinkRoute::Review(review) = route(&url, "openclaw") else {
                panic!("expected a review route for {family}");
            };
            assert_eq!(
                review.dashboard_url(&base).as_str(),
                format!("https://gateway.example/control/{suffix}#token=trusted-fixture")
            );
            let external_auth = Url::parse(&format!(
                "openclaw://{family}/install?name=%40owner%2Ftool#token=external-fixture"
            ))
            .unwrap();
            assert_eq!(route(&external_auth, "openclaw"), DeepLinkRoute::FocusOnly);
        }
    }

    #[test]
    fn malformed_or_action_bearing_links_only_focus_the_app() {
        for family in ["plugins", "skills", "templates"] {
            for tail in [
                "/install",
                "/install?name=",
                "/install?package=tool",
                "/install?name=tool&name=other",
                "/install?name=tool&enable=true",
                "/install?name=tool&gateway=https%3A%2F%2Fother.example",
                "/install?name=tool&",
                "/install?name=tool#",
                "/install?name=tool#token=secret",
                "/install/?name=tool",
                "/install/enable?name=tool",
                "/enable?name=tool",
                "/%69nstall?name=tool",
                ":443/install?name=tool",
            ] {
                let input = format!("openclaw://{family}{tail}");
                assert_eq!(
                    route(&Url::parse(&input).unwrap(), "openclaw"),
                    DeepLinkRoute::FocusOnly,
                    "{input}"
                );
            }
            for authority in [format!("user@{family}"), format!("user:secret@{family}")] {
                let url = Url::parse(&format!("openclaw://{authority}/install?name=tool")).unwrap();
                assert_eq!(route(&url, "openclaw"), DeepLinkRoute::FocusOnly);
            }
            for name in [
                "Tool",
                "@Owner/tool",
                "@owner/Tool",
                "../tool",
                "%2e%2e%2Ftool",
                ".",
                "..",
                "@owner/..",
                "@../tool",
                "@owner/tool/extra",
                "owner/tool",
                "@owner",
                "@/tool",
                "@owner/",
                "-tool",
                "_tool",
                "tool%00",
                "tool%20",
                "tool+name",
                "tool%252Fextra",
                "tool%5Cextra",
                "caf%C3%A9",
                "tool%26enable%3Dtrue",
            ] {
                let input = format!("openclaw://{family}/install?name={name}");
                assert_eq!(
                    route(&Url::parse(&input).unwrap(), "openclaw"),
                    DeepLinkRoute::FocusOnly,
                    "{input}"
                );
            }
        }
    }

    #[test]
    fn package_names_are_bounded_to_214_bytes_and_preserved_exactly() {
        for name in [
            "a".repeat(214),
            format!("@a/{}", "b".repeat(211)),
            "@owner.name/tool_1.2-3".into(),
            "0".into(),
        ] {
            let url = Url::parse(&format!("openclaw://skills/install?name={name}")).unwrap();
            let DeepLinkRoute::Review(review) = route(&url, "openclaw") else {
                panic!("valid name rejected");
            };
            assert_eq!(review.name, name);
        }
        for name in ["a".repeat(215), format!("@a/{}", "b".repeat(212))] {
            let url = Url::parse(&format!("openclaw://skills/install?name={name}")).unwrap();
            assert_eq!(route(&url, "openclaw"), DeepLinkRoute::FocusOnly);
        }
    }

    #[test]
    fn review_urls_support_loopback_and_base_paths_without_switching_gateway() {
        let DeepLinkRoute::Review(review) = route(
            &Url::parse("openclaw://skills/install?name=tool_1.2-3").unwrap(),
            "openclaw",
        ) else {
            panic!("review");
        };
        for (base, expected) in [
            (
                "http://127.0.0.1:18789/#token=fixture",
                "http://127.0.0.1:18789/skills?clawhub=tool_1.2-3#token=fixture",
            ),
            (
                "https://gateway.example/control",
                "https://gateway.example/control/skills?clawhub=tool_1.2-3",
            ),
        ] {
            assert_eq!(
                review.dashboard_url(&Url::parse(base).unwrap()).as_str(),
                expected
            );
        }
    }

    #[test]
    fn dashboard_focus_and_isolated_profile_semantics_are_unchanged() {
        for (input, scheme, expected) in [
            (
                "openclaw://dashboard/ignored?source=test",
                "openclaw",
                DeepLinkRoute::Dashboard,
            ),
            (
                "openclaw://settings/dashboard",
                "openclaw",
                DeepLinkRoute::FocusOnly,
            ),
            ("https://dashboard/", "openclaw", DeepLinkRoute::FocusOnly),
            (
                "https://plugins/install?name=tool",
                "openclaw",
                DeepLinkRoute::FocusOnly,
            ),
            (
                "openclaw://dashboard",
                "openclaw-aot",
                DeepLinkRoute::FocusOnly,
            ),
            (
                "openclaw-aot://dashboard",
                "openclaw-aot",
                DeepLinkRoute::Dashboard,
            ),
        ] {
            assert_eq!(route(&Url::parse(input).unwrap(), scheme), expected);
        }
        let url = Url::parse("openclaw-aot://plugins/install?name=tool").unwrap();
        assert!(matches!(
            route(&url, "openclaw-aot"),
            DeepLinkRoute::Review(_)
        ));
        assert_eq!(route(&url, "openclaw"), DeepLinkRoute::FocusOnly);
        let mixed_case = Url::parse("OPENCLAW://Skills/install?name=tool").unwrap();
        assert!(matches!(
            route(&mixed_case, "openclaw"),
            DeepLinkRoute::Review(_)
        ));
    }
}
