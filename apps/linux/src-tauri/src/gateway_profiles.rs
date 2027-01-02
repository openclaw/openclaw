use crate::remote_gateway::{self, RemoteGatewayRequest};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{BTreeSet, HashSet};
#[cfg(any(target_os = "linux", test))]
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use zeroize::Zeroizing;

const REGISTRY_ACCOUNT: &str = "registry-v1";
const NOT_FOUND: &str = "That saved Gateway no longer exists.";
const CORRUPT: &str =
    "Saved Gateway settings could not be read. The existing credential record has been preserved.";

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct GatewayProfileSummary {
    pub id: String,
    pub name: String,
    pub transport: String,
    pub url: Option<String>,
    pub ssh_target: Option<String>,
    pub remote_port: Option<u16>,
    pub tls_fingerprint: Option<String>,
    pub has_token: bool,
    pub has_password: bool,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SavedGateway {
    pub id: String,
    pub revision: String,
    pub name: String,
    pub request: RemoteGatewayRequest,
    /// Names this profile's dashboard storage. Saving a removed endpoint again
    /// issues a new one, so it never inherits the removed profile's pairing.
    /// Profiles saved before dashboards kept storage have none.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub browser_storage: Option<String>,
}

impl SavedGateway {
    #[cfg(any(target_os = "linux", test))]
    fn browser_storage_key(&self) -> String {
        digest(&format!(
            "{}\n{}",
            self.id,
            self.browser_storage.as_deref().unwrap_or_default()
        ))
    }

    fn summary(&self) -> GatewayProfileSummary {
        GatewayProfileSummary {
            id: self.id.clone(),
            name: self.name.clone(),
            transport: self.request.transport.clone(),
            url: self.request.url.clone(),
            ssh_target: self.request.ssh_target.clone(),
            remote_port: self.request.remote_port,
            tls_fingerprint: self.request.tls_fingerprint.clone(),
            has_token: self.request.token.is_some(),
            has_password: self.request.password.is_some(),
        }
    }
}

#[derive(Clone, Deserialize, Serialize)]
struct Registry {
    version: u32,
    profiles: Vec<SavedGateway>,
    selected: Option<String>,
    #[serde(default)]
    keep_computer_awake: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    desktop_sharing_enabled: Option<bool>,
    #[serde(default, skip_serializing_if = "BTreeSet::is_empty")]
    microphone_access: BTreeSet<String>,
}

impl Default for Registry {
    fn default() -> Self {
        Self {
            version: 1,
            profiles: Vec::new(),
            selected: None,
            keep_computer_awake: false,
            desktop_sharing_enabled: None,
            microphone_access: BTreeSet::new(),
        }
    }
}

trait RegistryCredential: Send + Sync {
    fn read(&self) -> Result<Option<Vec<u8>>, String>;
    fn write(&self, value: &[u8]) -> Result<(), String>;
}

struct SystemCredential {
    service: String,
}

impl SystemCredential {
    fn for_profile(namespace: &str, isolated_profile: bool) -> Self {
        let base = if isolated_profile {
            "ai.openclaw.tauri.aot.gateway-profiles"
        } else {
            "ai.openclaw.tauri.gateway-profiles"
        };
        // Debug signatures must never create the release app's Keychain ACL.
        let debug = if cfg!(debug_assertions) { ".debug" } else { "" };
        Self {
            service: format!("{base}{debug}.{}", digest(namespace)),
        }
    }
}

fn credential_error(error: keyring::Error) -> String {
    #[cfg(target_os = "macos")]
    if let keyring::Error::PlatformFailure(cause) | keyring::Error::NoStorageAccess(cause) = &error
    {
        if let Some(cause) = cause.downcast_ref::<security_framework::base::Error>() {
            return match cause.code() {
                // Isolated launch environments can hide an existing user keychain.
                -25307 => "Saved Gateways are unavailable because OpenClaw-Tauri could not find a default keychain in its current launch environment (macOS error -25307). Quit and reopen the app from Finder, then try again.".to_string(),
                -25294 => "Saved Gateways are unavailable because OpenClaw-Tauri could not find the configured keychain in its current launch environment (macOS error -25294). Quit and reopen the app from Finder. If this persists, check the keychain configuration in Keychain Access.".to_string(),
                -25291 => "macOS Keychain is unavailable. Try again after your login session is ready.".to_string(),
                -25308 | -25293 => "macOS denied access to the login keychain. Unlock it in Keychain Access or approve OpenClaw-Tauri access, then try again.".to_string(),
                -128 => "Access to saved Gateways was canceled. Try again and approve Keychain access when prompted.".to_string(),
                code => format!("Could not access saved Gateways in macOS Keychain (error {code}). Check Keychain Access and try again."),
            };
        }
    }
    // Backend errors can contain credential bytes or entry metadata. Only a
    // typed macOS status code above is safe to include in the user message.
    match error {
        keyring::Error::TooLong(_, _) => "These saved Gateways exceed the system credential store's size limit. Shorten or remove an entry, then try again.".to_string(),
        keyring::Error::NoDefaultStore => "The system credential store is unavailable. Check that your keychain or credential vault is configured, then restart OpenClaw.".to_string(),
        keyring::Error::BadEncoding(_) | keyring::Error::BadDataFormat(_, _) | keyring::Error::BadStoreFormat(_) => CORRUPT.to_string(),
        _ => "Could not access saved Gateways in the system credential store. Check that your keychain or credential vault is available, then try again.".to_string(),
    }
}

impl RegistryCredential for SystemCredential {
    fn read(&self) -> Result<Option<Vec<u8>>, String> {
        let entry =
            keyring::Entry::new(&self.service, REGISTRY_ACCOUNT).map_err(credential_error)?;
        match entry.get_secret() {
            Ok(value) => Ok(Some(value)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(error) => Err(credential_error(error)),
        }
    }

    fn write(&self, value: &[u8]) -> Result<(), String> {
        keyring::Entry::new(&self.service, REGISTRY_ACCOUNT)
            .and_then(|entry| entry.set_secret(value))
            .map_err(credential_error)
    }
}

pub(crate) struct GatewayProfiles {
    credential: Box<dyn RegistryCredential>,
    registry: Mutex<Option<Registry>>,
    // Scopes browser data like the credential record, so named app profiles and
    // debug builds never share a saved Gateway's WebKit storage.
    #[cfg_attr(not(any(target_os = "linux", test)), allow(dead_code))]
    browser_scope: String,
}

impl GatewayProfiles {
    pub fn new(namespace: &str) -> Self {
        let credential = SystemCredential::for_profile(namespace, crate::test_profile::enabled());
        Self {
            browser_scope: digest(&credential.service),
            credential: Box::new(credential),
            registry: Mutex::new(None),
        }
    }

    /// Browser storage for one saved Gateway. Renames and credential edits keep
    /// the dashboard's device identity; a different endpoint, or an endpoint
    /// saved again after removal, starts clean.
    #[cfg(any(target_os = "linux", test))]
    pub fn browser_data_dir(&self, root: &Path, id: &str) -> Result<PathBuf, String> {
        let key = self.get(id)?.browser_storage_key();
        Ok(root.join(&self.browser_scope).join(key))
    }

    /// Deletes browser storage whose Gateway is no longer saved. WebKitGTK keeps
    /// a data directory in use until the app exits, so a Gateway removed during
    /// a session is cleaned up at the next launch. Saved profiles are never
    /// touched, and holding the registry lock keeps a concurrent save from
    /// losing the directory of the profile it adds.
    #[cfg(any(target_os = "linux", test))]
    pub fn prune_browser_data(&self, root: &Path) -> Result<(), String> {
        let scope = root.join(&self.browser_scope);
        // Without saved-Gateway storage there is nothing to prune; skip the
        // credential store entirely.
        if !scope.is_dir() {
            return Ok(());
        }
        let mut cache = self.registry.lock().map_err(|_| CORRUPT)?;
        // An unreadable registry returns here, so storage is never pruned
        // against a partial profile list.
        let kept: HashSet<String> = self
            .load(&mut cache)?
            .profiles
            .iter()
            .map(SavedGateway::browser_storage_key)
            .collect();
        let entries = std::fs::read_dir(&scope)
            .map_err(|_| "Could not read saved Gateway browser storage.")?;
        for entry in entries.flatten() {
            if entry
                .file_name()
                .to_str()
                .is_some_and(|name| kept.contains(name))
            {
                continue;
            }
            let path = entry.path();
            let removed = match entry.file_type() {
                Ok(kind) if kind.is_dir() => std::fs::remove_dir_all(&path),
                _ => std::fs::remove_file(&path),
            };
            if removed.is_err() {
                eprintln!("Browser storage for a removed Gateway could not be deleted.");
            }
        }
        Ok(())
    }

    pub fn list(&self) -> Result<Vec<GatewayProfileSummary>, String> {
        let mut cache = self.registry.lock().map_err(|_| CORRUPT)?;
        let mut profiles: Vec<_> = self
            .load(&mut cache)?
            .profiles
            .iter()
            .map(SavedGateway::summary)
            .collect();
        profiles.sort_by_cached_key(|profile| (profile.name.to_lowercase(), profile.id.clone()));
        Ok(profiles)
    }

    pub fn get(&self, id: &str) -> Result<SavedGateway, String> {
        let mut cache = self.registry.lock().map_err(|_| CORRUPT)?;
        self.load(&mut cache)?
            .profiles
            .iter()
            .find(|profile| profile.id == id)
            .cloned()
            .ok_or_else(|| NOT_FOUND.to_string())
    }

    pub fn save(
        &self,
        name: &str,
        replacing: Option<&str>,
        request: RemoteGatewayRequest,
    ) -> Result<GatewayProfileSummary, String> {
        let (mut request, endpoint) = canonical_request(request)?;
        let id = format!("manual-{}", digest(&endpoint));
        let name = match name.trim() {
            "" => endpoint,
            name => name.to_string(),
        };
        let mut cache = self.registry.lock().map_err(|_| CORRUPT)?;
        let mut next = self.load(&mut cache)?.clone();
        if let Some(previous) = replacing {
            if !next.profiles.iter().any(|profile| profile.id == previous) {
                return Err(NOT_FOUND.to_string());
            }
            if previous != id && next.profiles.iter().any(|profile| profile.id == id) {
                return Err("That Gateway is already saved. Edit its existing entry.".to_string());
            }
        }
        let existing = next.profiles.iter().find(|profile| profile.id == id);
        if request.token.is_none() && request.password.is_none() {
            if let Some(saved) = existing {
                request.token = saved.request.token.clone();
                request.password = saved.request.password.clone();
            }
        }
        let browser_storage = match existing {
            Some(saved) => saved.browser_storage.clone(),
            None => Some(uuid::Uuid::new_v4().to_string()),
        };
        let saved = SavedGateway {
            id,
            revision: uuid::Uuid::new_v4().to_string(),
            name,
            request,
            browser_storage,
        };
        let summary = saved.summary();
        if let Some(previous) = replacing.filter(|previous| *previous != saved.id) {
            next.microphone_access.remove(previous);
        }
        next.profiles
            .retain(|profile| profile.id != saved.id && Some(profile.id.as_str()) != replacing);
        if replacing.is_some()
            && replacing != Some(saved.id.as_str())
            && next.selected.as_deref() == replacing
        {
            // The new endpoint becomes selected only after its window loads.
            next.selected = None;
        }
        next.profiles.push(saved);
        self.commit(&mut cache, next)?;
        Ok(summary)
    }

    pub fn remove(&self, id: &str) -> Result<(), String> {
        let mut cache = self.registry.lock().map_err(|_| CORRUPT)?;
        let mut next = self.load(&mut cache)?.clone();
        if !next.profiles.iter().any(|profile| profile.id == id) {
            return Err(NOT_FOUND.to_string());
        }
        next.profiles.retain(|profile| profile.id != id);
        next.microphone_access.remove(id);
        if next.selected.as_deref() == Some(id) {
            next.selected = None;
        }
        self.commit(&mut cache, next)
    }

    #[cfg(target_os = "linux")]
    pub fn microphone_access(&self) -> Result<BTreeSet<String>, String> {
        let mut cache = self.registry.lock().map_err(|_| CORRUPT)?;
        Ok(self.load(&mut cache)?.microphone_access.clone())
    }

    #[cfg(target_os = "linux")]
    pub fn microphone_choices(&self) -> Result<Vec<(String, String)>, String> {
        let mut cache = self.registry.lock().map_err(|_| CORRUPT)?;
        let registry = self.load(&mut cache)?;
        let mut choices = Vec::new();
        for key in &registry.microphone_access {
            let label = match registry.profiles.iter().find(|profile| profile.id == *key) {
                Some(profile) => {
                    let (_, endpoint) = canonical_request(profile.request.clone())?;
                    format!("{} (saved) — {endpoint}", profile.name)
                }
                None => format!("Primary Gateway — {key}"),
            };
            choices.push((key.clone(), label));
        }
        choices.sort_by(|a, b| a.1.cmp(&b.1));
        Ok(choices)
    }

    #[cfg(target_os = "linux")]
    pub fn set_microphone_access(&self, key: &str, allowed: bool) -> Result<(), String> {
        let mut cache = self.registry.lock().map_err(|_| CORRUPT)?;
        let mut next = self.load(&mut cache)?.clone();
        let changed = if allowed {
            next.microphone_access.insert(key.to_owned())
        } else {
            next.microphone_access.remove(key)
        };
        if changed {
            self.commit(&mut cache, next)?;
        }
        Ok(())
    }

    pub fn keep_computer_awake(&self) -> Result<bool, String> {
        let mut cache = self.registry.lock().map_err(|_| CORRUPT)?;
        Ok(self.load(&mut cache)?.keep_computer_awake)
    }

    pub fn set_keep_computer_awake(&self, enabled: bool) -> Result<(), String> {
        self.set_preference(|next| Ok((&mut next.keep_computer_awake, enabled)))
    }

    pub fn selected(&self) -> Result<Option<String>, String> {
        let mut cache = self.registry.lock().map_err(|_| CORRUPT)?;
        Ok(self.load(&mut cache)?.selected.clone())
    }

    pub fn desktop_sharing_enabled(&self) -> Result<Option<bool>, String> {
        let mut cache = self.registry.lock().map_err(|_| CORRUPT)?;
        Ok(self.load(&mut cache)?.desktop_sharing_enabled)
    }

    pub fn set_desktop_sharing_enabled(&self, enabled: bool) -> Result<(), String> {
        self.set_preference(|next| Ok((&mut next.desktop_sharing_enabled, Some(enabled))))
    }

    pub fn remember(&self, id: Option<&str>) -> Result<(), String> {
        self.set_preference(|next| {
            if id.is_some_and(|id| !next.profiles.iter().any(|profile| profile.id == id)) {
                return Err(NOT_FOUND.to_string());
            }
            Ok((&mut next.selected, id.map(str::to_string)))
        })
    }

    fn set_preference<T: PartialEq>(
        &self,
        field: impl FnOnce(&mut Registry) -> Result<(&mut T, T), String>,
    ) -> Result<(), String> {
        let mut cache = self.registry.lock().map_err(|_| CORRUPT)?;
        let mut next = self.load(&mut cache)?.clone();
        let (current, value) = field(&mut next)?;
        if *current == value {
            return Ok(());
        }
        *current = value;
        self.commit(&mut cache, next)
    }

    fn load<'a>(&self, cache: &'a mut Option<Registry>) -> Result<&'a Registry, String> {
        if cache.is_none() {
            let registry = match self.credential.read()? {
                Some(bytes) => {
                    let bytes = Zeroizing::new(bytes);
                    let mut registry: Registry =
                        serde_json::from_slice(&bytes).map_err(|_| CORRUPT)?;
                    if registry.version != 1 {
                        return Err(
                            "This version of OpenClaw can’t open your saved Gateways. Update the app and try again. Nothing was deleted.".to_string(),
                        );
                    }
                    let mut ids = HashSet::new();
                    for saved in &registry.profiles {
                        let (_, endpoint) =
                            canonical_request(saved.request.clone()).map_err(|_| CORRUPT)?;
                        if saved.id != format!("manual-{}", digest(&endpoint))
                            || uuid::Uuid::parse_str(&saved.revision).is_err()
                            || saved
                                .browser_storage
                                .as_deref()
                                .is_some_and(|key| uuid::Uuid::parse_str(key).is_err())
                            || !ids.insert(saved.id.as_str())
                        {
                            return Err(CORRUPT.to_string());
                        }
                    }
                    if registry
                        .selected
                        .as_deref()
                        .is_some_and(|id| !ids.contains(id))
                    {
                        // A removed selection falls back to Primary. Reading
                        // it must not rewrite otherwise valid credentials.
                        registry.selected = None;
                    }
                    registry
                }
                None => Registry::default(),
            };
            *cache = Some(registry);
        }
        Ok(cache.as_ref().expect("registry loaded"))
    }

    fn commit(&self, cache: &mut Option<Registry>, next: Registry) -> Result<(), String> {
        // Identity, credentials, and selection share one atomic vault replacement.
        // A failed write leaves the last readable registry authoritative in memory.
        let bytes = Zeroizing::new(serde_json::to_vec(&next).map_err(|_| CORRUPT)?);
        self.credential.write(&bytes)?;
        *cache = Some(next);
        Ok(())
    }
}

fn digest(value: &str) -> String {
    Sha256::digest(value.as_bytes())[..16]
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

fn canonical_request(
    mut request: RemoteGatewayRequest,
) -> Result<(RemoteGatewayRequest, String), String> {
    remote_gateway::validate_request(&request)?;
    request.token = remote_gateway::normalize_optional(request.token);
    request.password = remote_gateway::normalize_optional(request.password);
    let url = request
        .url
        .as_deref()
        .filter(|value| !value.trim().is_empty())
        .map(remote_gateway::normalize_gateway_url)
        .transpose()?;
    request.tls_fingerprint = request
        .tls_fingerprint
        .as_deref()
        .map(remote_gateway::normalize_tls_fingerprint)
        .transpose()?;
    request.url = url.as_ref().map(ToString::to_string);
    if request.transport == "ssh" {
        request.ssh_target = Some(canonical_ssh_target(&request)?);
        request.remote_port = Some(request.remote_port.unwrap_or(18789));
    } else {
        request.ssh_target = None;
        request.remote_port = None;
    }
    let endpoint = canonical_endpoint(&request)?;
    Ok((request, endpoint))
}

fn canonical_ssh_target(request: &RemoteGatewayRequest) -> Result<String, String> {
    let (target, port) = remote_gateway::validate_ssh_target(
        request
            .ssh_target
            .as_deref()
            .ok_or("Enter the SSH host running your Gateway.")?,
    )?;
    let (user, host) = target
        .split_once('@')
        .map_or((None, target.as_str()), |(user, host)| (Some(user), host));
    let target = if host.contains(':') {
        user.map_or_else(|| format!("[{host}]"), |user| format!("{user}@[{host}]"))
    } else {
        target
    };
    Ok(match port {
        Some(port) => format!("{target}:{port}"),
        None => target,
    })
}

pub(crate) fn canonical_endpoint(request: &RemoteGatewayRequest) -> Result<String, String> {
    if request.transport == "ssh" {
        let target = canonical_ssh_target(request)?;
        return Ok(format!(
            "ssh://{target}/{}",
            request.remote_port.unwrap_or(18789)
        ));
    }
    request
        .url
        .as_deref()
        .filter(|value| !value.trim().is_empty())
        .map(remote_gateway::normalize_gateway_url)
        .transpose()?
        .map(|url| url.to_string())
        .ok_or_else(|| "Enter the Gateway URL.".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;

    #[test]
    fn isolated_app_credential_service_never_reuses_the_shipped_service() {
        let namespace = "/fixture/home/.openclaw/openclaw.json";
        let suffix = digest(namespace);
        let debug = if cfg!(debug_assertions) { ".debug" } else { "" };
        let normal = SystemCredential::for_profile(namespace, false);
        assert_eq!(
            normal.service,
            format!("ai.openclaw.tauri.gateway-profiles{debug}.{suffix}")
        );
        let isolated = SystemCredential::for_profile(namespace, true);
        assert_eq!(
            isolated.service,
            format!("ai.openclaw.tauri.aot.gateway-profiles{debug}.{suffix}")
        );
        assert_ne!(normal.service, isolated.service);
    }

    #[derive(Default)]
    struct MemoryState {
        value: Option<Vec<u8>>,
        reads: usize,
        fail_write: bool,
    }

    #[derive(Clone, Default)]
    struct MemoryCredential(Arc<Mutex<MemoryState>>);

    impl RegistryCredential for MemoryCredential {
        fn read(&self) -> Result<Option<Vec<u8>>, String> {
            let mut state = self.0.lock().unwrap();
            state.reads += 1;
            Ok(state.value.clone())
        }

        fn write(&self, value: &[u8]) -> Result<(), String> {
            let mut state = self.0.lock().unwrap();
            if state.fail_write {
                return Err("Credential vault is locked.".to_string());
            }
            state.value = Some(value.to_vec());
            Ok(())
        }
    }

    fn store(credential: &MemoryCredential) -> GatewayProfiles {
        GatewayProfiles {
            credential: Box::new(credential.clone()),
            registry: Mutex::new(None),
            browser_scope: "fixture-scope".into(),
        }
    }

    fn request(url: &str, token: Option<&str>) -> RemoteGatewayRequest {
        RemoteGatewayRequest {
            transport: "direct".to_string(),
            url: Some(url.to_string()),
            ssh_target: None,
            token: token.map(str::to_string),
            password: None,
            remote_port: None,
            tls_fingerprint: None,
        }
    }

    #[test]
    #[cfg(target_os = "linux")]
    fn microphone_consent_survives_restart_but_not_removal_or_replacement() {
        let vault = MemoryCredential::default();
        vault.0.lock().unwrap().value =
            Some(br#"{"version":1,"profiles":[],"selected":null}"#.to_vec());
        let profiles = store(&vault);
        assert!(profiles.microphone_access().unwrap().is_empty());
        let primary = "wss://example.org/home";
        let studio = request("https://example.org/studio", Some("fixture"));
        let id = profiles.save("Studio", None, studio.clone()).unwrap().id;
        profiles.set_microphone_access(primary, true).unwrap();
        profiles.set_microphone_access(&id, true).unwrap();
        let profiles = store(&vault);
        assert_eq!(
            profiles.microphone_access().unwrap(),
            BTreeSet::from([id.clone(), primary.into()])
        );
        profiles.set_microphone_access(primary, false).unwrap();
        assert_eq!(
            store(&vault).microphone_access().unwrap(),
            BTreeSet::from([id.clone()])
        );
        profiles.remove(&id).unwrap();
        profiles.save("Studio", None, studio).unwrap();
        assert!(store(&vault).microphone_access().unwrap().is_empty());
        profiles.set_microphone_access(&id, true).unwrap();
        profiles
            .save(
                "Office",
                Some(&id),
                request("https://example.org/office", None),
            )
            .unwrap();
        assert!(store(&vault).microphone_access().unwrap().is_empty());
    }

    #[test]
    #[cfg(target_os = "linux")]
    fn native_microphone_choices_revoke_one_grant_without_an_open_dashboard() {
        let vault = MemoryCredential::default();
        let profiles = store(&vault);
        let primary = "wss://example.org/studio";
        let studio = profiles
            .save("Studio", None, request(primary, Some("fixture")))
            .unwrap();
        profiles
            .save("Other", None, request("wss://other.example.org", None))
            .unwrap();
        let ssh = "ssh://host:22/18789/office";
        for key in [primary, studio.id.as_str(), ssh] {
            profiles.set_microphone_access(key, true).unwrap();
        }

        let profiles = store(&vault);
        let choices = profiles.microphone_choices().unwrap();
        assert_eq!(
            choices,
            [
                (ssh.to_owned(), format!("Primary Gateway — {ssh}")),
                (primary.to_owned(), format!("Primary Gateway — {primary}")),
                (studio.id.clone(), format!("Studio (saved) — {primary}")),
            ]
        );
        let (key, _) = &choices[1];
        vault.0.lock().unwrap().fail_write = true;
        assert!(profiles.set_microphone_access(key, false).is_err());
        assert_eq!(profiles.microphone_choices().unwrap(), choices);
        vault.0.lock().unwrap().fail_write = false;
        profiles.set_microphone_access(key, false).unwrap();
        assert_eq!(
            store(&vault).microphone_access().unwrap(),
            BTreeSet::from([studio.id, ssh.into()])
        );
    }

    #[test]
    #[cfg(target_os = "linux")]
    fn failed_microphone_save_does_not_silently_grant_access() {
        let vault = MemoryCredential::default();
        let profiles = store(&vault);
        vault.0.lock().unwrap().fail_write = true;
        assert!(profiles
            .set_microphone_access("wss://example.org", true)
            .is_err());
        assert!(profiles.microphone_access().unwrap().is_empty());
        assert!(store(&vault).microphone_access().unwrap().is_empty());
    }

    #[test]
    fn keep_awake_defaults_off_and_preserves_profiles_selection_and_credentials() {
        let vault = MemoryCredential::default();
        // Existing registry bytes have no power preference; reading must not rewrite them.
        vault.0.lock().unwrap().value =
            Some(br#"{"version":1,"profiles":[],"selected":null}"#.to_vec());
        let before = vault.0.lock().unwrap().value.clone();
        let profiles = store(&vault);
        assert!(!profiles.keep_computer_awake().unwrap());
        assert_eq!(vault.0.lock().unwrap().value, before);
        let profile = profiles
            .save(
                "Studio",
                None,
                request("https://studio.example", Some("synthetic-token")),
            )
            .unwrap();
        profiles.remember(Some(&profile.id)).unwrap();
        profiles.set_keep_computer_awake(true).unwrap();
        let restarted = store(&vault);
        assert!(restarted.keep_computer_awake().unwrap());
        assert_eq!(
            restarted.selected().unwrap().as_deref(),
            Some(profile.id.as_str())
        );
        assert_eq!(
            restarted.get(&profile.id).unwrap().request.token.as_deref(),
            Some("synthetic-token")
        );
        restarted.set_keep_computer_awake(false).unwrap();
        assert!(!store(&vault).keep_computer_awake().unwrap());
        assert_eq!(store(&vault).list().unwrap().len(), 1);
    }

    #[test]
    fn failed_keep_awake_save_preserves_the_vault_and_cached_preference() {
        let vault = MemoryCredential::default();
        let profiles = store(&vault);
        profiles.set_keep_computer_awake(true).unwrap();
        let bytes = vault.0.lock().unwrap().value.clone();
        vault.0.lock().unwrap().fail_write = true;
        assert!(profiles.set_keep_computer_awake(false).is_err());
        assert!(profiles.keep_computer_awake().unwrap());
        assert!(store(&vault).keep_computer_awake().unwrap());
        assert_eq!(vault.0.lock().unwrap().value, bytes);
    }

    #[test]
    fn desktop_preference_preserves_absence_and_persists_independently_of_keep_awake() {
        let vault = MemoryCredential::default();
        vault.0.lock().unwrap().value = Some(
            br#"{"version":1,"profiles":[],"selected":null,"keep_computer_awake":true}"#.to_vec(),
        );
        let profiles = store(&vault);
        let before = vault.0.lock().unwrap().value.clone();
        assert_eq!(profiles.desktop_sharing_enabled().unwrap(), None);
        assert_eq!(vault.0.lock().unwrap().value, before);
        profiles.set_desktop_sharing_enabled(false).unwrap();
        let restarted = store(&vault);
        assert_eq!(restarted.desktop_sharing_enabled().unwrap(), Some(false));
        assert!(restarted.keep_computer_awake().unwrap());
        vault.0.lock().unwrap().fail_write = true;
        assert!(restarted.set_desktop_sharing_enabled(true).is_err());
        assert_eq!(restarted.desktop_sharing_enabled().unwrap(), Some(false));
        assert_eq!(
            store(&vault).desktop_sharing_enabled().unwrap(),
            Some(false)
        );
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn credential_errors_scope_missing_keychains_to_the_app_and_distinguish_denied_access() {
        for (code, no_storage_access, guidance, may_suggest_unlock) in [
            (-25307, false, "default keychain", false),
            (-25294, true, "configured keychain", false),
            (-25291, true, "Keychain is unavailable", false),
            (-25308, false, "Unlock", true),
            (-25293, false, "Unlock", true),
            (-128, false, "canceled", false),
            (-77777, false, "-77777", false),
        ] {
            let cause = Box::new(security_framework::base::Error::from_code(code));
            let error = if no_storage_access {
                keyring::Error::NoStorageAccess(cause)
            } else {
                keyring::Error::PlatformFailure(cause)
            };
            let message = credential_error(error);
            assert!(
                message.contains(guidance),
                "wrong guidance for OSStatus {code}"
            );
            if matches!(code, -25307 | -25294) {
                assert!(message.contains("current launch environment"));
                assert!(message.contains(&code.to_string()));
                assert!(message.contains("Finder"));
                assert!(!message.contains("restore"));
                assert!(!message.contains("macOS has no"));
            }
            if code == -25294 {
                assert!(message.contains("If this persists"));
                assert!(message.contains("Keychain Access"));
            }
            if !may_suggest_unlock {
                assert!(!message.to_lowercase().contains("unlock"));
            }
        }
    }

    #[test]
    fn credential_errors_never_format_secret_bearing_backend_payloads() {
        for error in [
            keyring::Error::NoDefaultStore,
            keyring::Error::BadEncoding(b"fixture-secret".to_vec()),
            keyring::Error::BadDataFormat(
                b"fixture-secret".to_vec(),
                Box::new(std::io::Error::other("fixture-secret")),
            ),
            keyring::Error::BadStoreFormat("fixture-secret".to_string()),
            keyring::Error::Invalid("fixture-secret".to_string(), "fixture-secret".to_string()),
            keyring::Error::PlatformFailure(Box::new(std::io::Error::other("fixture-secret"))),
            keyring::Error::NoStorageAccess(Box::new(std::io::Error::other("fixture-secret"))),
        ] {
            let message = credential_error(error);
            assert!(!message.contains("fixture-secret"));
            assert!(!message.contains("Tauri"));
            assert!(!message.to_lowercase().contains("unlock"));
        }
    }

    #[test]
    fn restart_restores_profiles_credentials_and_selection_without_exposing_secrets() {
        let vault = MemoryCredential::default();
        let profiles = store(&vault);
        let saved = profiles
            .save(
                "Studio",
                None,
                request("https://studio.example", Some("fixture-secret")),
            )
            .unwrap();
        profiles.remember(Some(&saved.id)).unwrap();
        drop(profiles);

        let restarted = store(&vault);
        assert_eq!(
            restarted.selected().unwrap().as_deref(),
            Some(saved.id.as_str())
        );
        let listing = restarted.list().unwrap();
        assert_eq!(listing[0].url.as_deref(), Some("wss://studio.example/"));
        assert_eq!(
            restarted.get(&saved.id).unwrap().request.token.as_deref(),
            Some("fixture-secret")
        );
        let projected = serde_json::to_value(&listing).unwrap();
        assert!(projected[0].get("token").is_none());
        assert!(projected[0].get("password").is_none());
        assert!(!format!("{listing:?}").contains("fixture-secret"));
        assert_eq!(
            vault.0.lock().unwrap().reads,
            2,
            "one vault read per process owner"
        );
    }

    #[test]
    fn failed_writes_preserve_endpoint_credentials_and_selection_across_restart() {
        let vault = MemoryCredential::default();
        let profiles = store(&vault);
        let saved = profiles
            .save(
                "Studio",
                None,
                request("https://studio.example", Some("original")),
            )
            .unwrap();
        profiles.remember(Some(&saved.id)).unwrap();
        vault.0.lock().unwrap().fail_write = true;
        assert!(profiles
            .save(
                "Replacement",
                Some(&saved.id),
                request("https://other.example", Some("replacement"))
            )
            .is_err());
        assert!(profiles.remove(&saved.id).is_err());
        assert!(profiles.remember(None).is_err());
        for owner in [&profiles, &store(&vault)] {
            assert_eq!(owner.list().unwrap().len(), 1);
            assert_eq!(owner.get(&saved.id).unwrap().name, "Studio");
            assert_eq!(
                owner.get(&saved.id).unwrap().request.token.as_deref(),
                Some("original")
            );
            assert_eq!(
                owner.selected().unwrap().as_deref(),
                Some(saved.id.as_str())
            );
        }
    }

    #[test]
    fn renaming_retains_identity_but_endpoint_changes_never_copy_credentials() {
        let vault = MemoryCredential::default();
        let profiles = store(&vault);
        let saved = profiles
            .save(
                "Studio",
                None,
                request("https://studio.example", Some("original")),
            )
            .unwrap();
        profiles.remember(Some(&saved.id)).unwrap();
        let revision = profiles.get(&saved.id).unwrap().revision;
        let renamed = profiles
            .save(
                "Desk",
                Some(&saved.id),
                request("wss://studio.example/", None),
            )
            .unwrap();
        assert_eq!(renamed.id, saved.id);
        assert_ne!(profiles.get(&saved.id).unwrap().revision, revision);
        assert_eq!(
            profiles.selected().unwrap().as_deref(),
            Some(saved.id.as_str())
        );
        assert_eq!(
            profiles.get(&saved.id).unwrap().request.token.as_deref(),
            Some("original")
        );
        let moved = profiles
            .save(
                "Desk",
                Some(&saved.id),
                request("wss://other.example/", None),
            )
            .unwrap();
        assert_ne!(moved.id, saved.id);
        assert!(profiles.get(&saved.id).is_err());
        assert!(profiles.get(&moved.id).unwrap().request.token.is_none());
        assert!(profiles.selected().unwrap().is_none());
        assert!(store(&vault).selected().unwrap().is_none());
        profiles.remember(Some(&moved.id)).unwrap();
        assert_eq!(
            profiles.selected().unwrap().as_deref(),
            Some(moved.id.as_str())
        );
        let mut ssh = request("ws://127.0.0.1:49801", None);
        ssh.transport = "ssh".into();
        ssh.ssh_target = Some("operator@studio.example".into());
        let tunneled = profiles
            .save("Desk over SSH", Some(&moved.id), ssh)
            .unwrap();
        assert_ne!(tunneled.id, moved.id);
        assert!(profiles.get(&moved.id).is_err());
        assert!(profiles.selected().unwrap().is_none());
        assert!(store(&vault).selected().unwrap().is_none());
        profiles.remember(Some(&tunneled.id)).unwrap();
        assert_eq!(
            profiles.selected().unwrap().as_deref(),
            Some(tunneled.id.as_str())
        );
        assert!(profiles.get(&tunneled.id).unwrap().request.token.is_none());
        profiles.remove(&tunneled.id).unwrap();
        let restarted = store(&vault);
        assert!(restarted.list().unwrap().is_empty());
        assert!(restarted.selected().unwrap().is_none());
    }

    #[test]
    fn credential_rotation_replaces_opposite_credential_and_canonical_endpoints_deduplicate() {
        let vault = MemoryCredential::default();
        let profiles = store(&vault);
        let saved = profiles
            .save(
                "Studio",
                None,
                request("https://STUDIO.example:443", Some("original")),
            )
            .unwrap();
        let mut replacement = request("wss://studio.example/", None);
        replacement.password = Some("fixture-password".to_string());
        let updated = profiles.save("Studio", None, replacement).unwrap();
        assert_eq!(updated.id, saved.id);
        assert_eq!(profiles.list().unwrap().len(), 1);
        let request = profiles.get(&saved.id).unwrap().request;
        assert!(request.token.is_none());
        assert_eq!(request.password.as_deref(), Some("fixture-password"));
    }

    #[test]
    fn ssh_identity_preserves_explicit_port_and_ignores_local_forwarding_port() {
        let vault = MemoryCredential::default();
        let profiles = store(&vault);
        let mut ssh = request("ws://127.0.0.1:49801", Some("original"));
        ssh.transport = "ssh".to_string();
        ssh.ssh_target = Some("operator@studio.example:22".to_string());
        let first = profiles.save("Studio", None, ssh.clone()).unwrap();
        ssh.url = Some("ws://127.0.0.1:49802".to_string());
        ssh.remote_port = Some(18789);
        let second = profiles.save("Studio", None, ssh.clone()).unwrap();
        assert_eq!(first.id, second.id);
        assert_eq!(profiles.list().unwrap().len(), 1);
        ssh.ssh_target = Some("operator@studio.example".to_string());
        let inherited = profiles.save("Studio alias", None, ssh).unwrap();
        assert_ne!(first.id, inherited.id);
    }

    #[test]
    fn saved_ssh_targets_reopen_with_the_original_host_and_port() {
        for (target, host, port) in [
            ("operator@studio.example", "operator@studio.example", None),
            (
                "operator@studio.example:22",
                "operator@studio.example",
                Some(22),
            ),
            (
                "operator@studio.example:2200",
                "operator@studio.example",
                Some(2200),
            ),
            ("operator@2001:db8::beef", "operator@2001:db8::beef", None),
            ("operator@[2001:db8::beef]", "operator@2001:db8::beef", None),
            (
                "operator@[2001:db8::beef]:22",
                "operator@2001:db8::beef",
                Some(22),
            ),
            (
                "operator@[2001:db8::beef]:2222",
                "operator@2001:db8::beef",
                Some(2222),
            ),
            ("::1", "::1", None),
            ("2001:db8::22", "2001:db8::22", None),
        ] {
            let vault = MemoryCredential::default();
            let mut ssh = request("ws://127.0.0.1:49801", None);
            ssh.transport = "ssh".into();
            ssh.ssh_target = Some(target.into());
            let saved = store(&vault).save("Studio", None, ssh).unwrap();
            let restored = store(&vault).get(&saved.id).unwrap().request;
            assert_eq!(
                remote_gateway::validate_ssh_target(restored.ssh_target.as_deref().unwrap())
                    .unwrap(),
                (host.into(), port),
                "{target}",
            );
        }
    }

    #[test]
    fn dangling_selected_preference_falls_back_without_rewriting_valid_profiles() {
        let vault = MemoryCredential::default();
        let profiles = store(&vault);
        let saved = profiles
            .save(
                "Studio",
                None,
                request("https://studio.example", Some("fixture-secret")),
            )
            .unwrap();
        drop(profiles);
        let mut record: serde_json::Value =
            serde_json::from_slice(vault.0.lock().unwrap().value.as_ref().unwrap()).unwrap();
        record["selected"] = serde_json::json!("removed-profile");
        let original = serde_json::to_vec(&record).unwrap();
        vault.0.lock().unwrap().value = Some(original.clone());

        let restarted = store(&vault);
        assert!(restarted.selected().unwrap().is_none());
        assert_eq!(restarted.list().unwrap().len(), 1);
        assert_eq!(
            restarted.get(&saved.id).unwrap().request.token.as_deref(),
            Some("fixture-secret")
        );
        assert_eq!(
            vault.0.lock().unwrap().value.as_ref(),
            Some(&original),
            "reading stale selection must not rewrite the credential vault"
        );
    }

    #[test]
    fn corrupt_and_newer_registries_are_never_overwritten() {
        for original in [
            b"not-json".to_vec(),
            br#"{"version":2,"profiles":[],"selected":null}"#.to_vec(),
            br#"{"version":1,"profiles":[{}],"selected":null}"#.to_vec(),
        ] {
            let vault = MemoryCredential::default();
            vault.0.lock().unwrap().value = Some(original.clone());
            let profiles = store(&vault);
            assert!(profiles.list().is_err());
            assert!(profiles
                .save(
                    "Studio",
                    None,
                    request("https://studio.example", Some("new"))
                )
                .is_err());
            assert_eq!(vault.0.lock().unwrap().value.as_ref(), Some(&original));
        }
    }

    fn browser_root(label: &str) -> PathBuf {
        std::env::temp_dir().join(format!(
            "openclaw-linux-gateway-browser-{label}-test-{}",
            uuid::Uuid::new_v4()
        ))
    }

    #[test]
    fn browser_storage_follows_the_endpoint_and_prunes_only_removed_gateways() {
        let root = browser_root("prune");
        let profiles = store(&MemoryCredential::default());
        let studio = profiles
            .save("Studio", None, request("https://studio.example", Some("a")))
            .unwrap();
        let desk = profiles
            .save("Desk", None, request("https://desk.example", None))
            .unwrap();
        let studio_dir = profiles.browser_data_dir(&root, &studio.id).unwrap();
        let desk_dir = profiles.browser_data_dir(&root, &desk.id).unwrap();
        assert_ne!(studio_dir, desk_dir);
        let renamed = profiles
            .save(
                "Studio desk",
                Some(&studio.id),
                request("wss://studio.example/", Some("rotated")),
            )
            .unwrap();
        assert_eq!(
            profiles.browser_data_dir(&root, &renamed.id).unwrap(),
            studio_dir
        );

        let other_app_profile = root.join("other-scope").join("kept");
        for dir in [&studio_dir, &desk_dir, &other_app_profile] {
            std::fs::create_dir_all(dir.join("storage")).unwrap();
        }
        let stray = studio_dir.parent().unwrap().join("stray");
        std::fs::write(&stray, b"fixture").unwrap();

        profiles.remove(&desk.id).unwrap();
        profiles.prune_browser_data(&root).unwrap();
        assert!(studio_dir.join("storage").is_dir());
        assert!(!desk_dir.exists());
        assert!(!stray.exists());
        assert!(
            other_app_profile.is_dir(),
            "other app profiles keep storage"
        );
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn removed_endpoint_saved_again_never_reuses_browser_storage() {
        let root = browser_root("readd");
        let vault = MemoryCredential::default();
        let profiles = store(&vault);
        let saved = profiles
            .save("Studio", None, request("https://studio.example", Some("a")))
            .unwrap();
        let removed_dir = profiles.browser_data_dir(&root, &saved.id).unwrap();
        profiles.remove(&saved.id).unwrap();
        assert!(profiles.browser_data_dir(&root, &saved.id).is_err());
        let again = profiles
            .save("Studio", None, request("https://studio.example", Some("a")))
            .unwrap();
        assert_eq!(again.id, saved.id);
        let fresh_dir = profiles.browser_data_dir(&root, &again.id).unwrap();
        assert_ne!(fresh_dir, removed_dir);

        std::fs::create_dir_all(&removed_dir).unwrap();
        std::fs::create_dir_all(&fresh_dir).unwrap();
        profiles.prune_browser_data(&root).unwrap();
        assert!(!removed_dir.exists());
        assert!(fresh_dir.is_dir());
        // The storage id is durable: a restarted app resolves the same directory.
        assert_eq!(
            store(&vault).browser_data_dir(&root, &again.id).unwrap(),
            fresh_dir
        );
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn profiles_saved_before_browser_storage_keep_a_stable_directory() {
        let root = browser_root("legacy");
        let vault = MemoryCredential::default();
        let saved = store(&vault)
            .save("Studio", None, request("https://studio.example", Some("a")))
            .unwrap();
        {
            let mut state = vault.0.lock().unwrap();
            let mut record: serde_json::Value =
                serde_json::from_slice(state.value.as_ref().unwrap()).unwrap();
            record["profiles"][0]
                .as_object_mut()
                .unwrap()
                .remove("browserStorage")
                .expect("new profiles record their storage id");
            state.value = Some(serde_json::to_vec(&record).unwrap());
        }
        let legacy = store(&vault);
        let dir = legacy.browser_data_dir(&root, &saved.id).unwrap();
        assert_eq!(
            store(&vault).browser_data_dir(&root, &saved.id).unwrap(),
            dir
        );
        legacy
            .save(
                "Studio desk",
                Some(&saved.id),
                request("https://studio.example", None),
            )
            .unwrap();
        assert_eq!(legacy.browser_data_dir(&root, &saved.id).unwrap(), dir);
    }

    #[test]
    fn malformed_browser_storage_ids_are_rejected_without_rewriting() {
        let vault = MemoryCredential::default();
        store(&vault)
            .save("Studio", None, request("https://studio.example", Some("a")))
            .unwrap();
        let original = {
            let mut state = vault.0.lock().unwrap();
            let mut record: serde_json::Value =
                serde_json::from_slice(state.value.as_ref().unwrap()).unwrap();
            record["profiles"][0]["browserStorage"] = serde_json::json!("../escape");
            state.value = Some(serde_json::to_vec(&record).unwrap());
            state.value.clone().unwrap()
        };
        let profiles = store(&vault);
        assert!(profiles.list().is_err());
        assert_eq!(vault.0.lock().unwrap().value.as_ref(), Some(&original));
    }

    #[cfg(unix)]
    #[test]
    fn pruning_never_follows_links_out_of_browser_storage() {
        let root = browser_root("links");
        let outside = browser_root("outside");
        let profiles = store(&MemoryCredential::default());
        let saved = profiles
            .save("Studio", None, request("https://studio.example", None))
            .unwrap();
        let dir = profiles.browser_data_dir(&root, &saved.id).unwrap();
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::create_dir_all(outside.join("storage")).unwrap();
        let link = dir.parent().unwrap().join("linked");
        std::os::unix::fs::symlink(&outside, &link).unwrap();
        profiles.prune_browser_data(&root).unwrap();
        assert!(std::fs::symlink_metadata(&link).is_err());
        assert!(outside.join("storage").is_dir());
        std::fs::remove_dir_all(&root).unwrap();
        std::fs::remove_dir_all(&outside).unwrap();
    }

    #[test]
    fn unreadable_registries_never_prune_browser_storage() {
        let root = browser_root("unreadable");
        let vault = MemoryCredential::default();
        vault.0.lock().unwrap().value = Some(b"not-json".to_vec());
        let profiles = store(&vault);
        // Without storage on disk the credential store is never read.
        assert!(profiles.prune_browser_data(&root).is_ok());
        let dir = root.join("fixture-scope").join("unknown");
        std::fs::create_dir_all(&dir).unwrap();
        assert!(profiles.prune_browser_data(&root).is_err());
        assert!(dir.is_dir());
        std::fs::remove_dir_all(&root).unwrap();
    }
}
