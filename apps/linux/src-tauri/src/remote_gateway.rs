use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::env;
use std::fs::{self, OpenOptions};
use std::io::{ErrorKind, Read, Write};
use std::net::{IpAddr, Ipv6Addr, SocketAddr, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Stdio};
#[cfg(windows)]
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc,
};
use std::sync::{Condvar, Mutex};
use std::thread;
use std::time::{Duration, Instant};
use tauri::Url;

const DEFAULT_GATEWAY_PORT: u16 = 18789;
const TUNNEL_READY_TIMEOUT: Duration = Duration::from_secs(8);

pub(crate) struct SshTunnel {
    child: Child,
    diagnostics_stop: Option<DiagnosticsStop>,
}

impl Drop for SshTunnel {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
        drop(self.diagnostics_stop.take());
    }
}

impl SshTunnel {
    fn new(child: Child) -> Self {
        Self {
            child,
            diagnostics_stop: None,
        }
    }

    fn discard_diagnostics(&mut self, reader: thread::Builder) -> Result<(), String> {
        if let Some(pipe) = self.child.stderr.take() {
            let stop = drain_diagnostics(pipe, reader).map_err(|error| {
                format!("Could not monitor the SSH tunnel: {error}. Try connecting again.")
            })?;
            self.diagnostics_stop = Some(stop);
        }
        Ok(())
    }
}

#[cfg(unix)]
type DiagnosticsStop = std::os::unix::net::UnixStream;

#[cfg(unix)]
fn drain_diagnostics(
    pipe: std::process::ChildStderr,
    reader: thread::Builder,
) -> std::io::Result<DiagnosticsStop> {
    let (stop, stopped) = std::os::unix::net::UnixStream::pair()?;
    reader.spawn(move || drain_until_stopped(pipe, stopped))?;
    Ok(stop)
}

#[cfg(windows)]
struct DiagnosticsStop {
    pipe: std::os::windows::io::OwnedHandle,
    stopping: Arc<AtomicBool>,
    reader: thread::JoinHandle<()>,
}

#[cfg(windows)]
impl Drop for DiagnosticsStop {
    fn drop(&mut self) {
        use std::os::windows::io::AsRawHandle;
        use windows::Win32::{Foundation::HANDLE, System::IO::CancelIoEx};
        self.stopping.store(true, Ordering::Release);
        while !self.reader.is_finished() {
            // SAFETY: `pipe` stays open for the call, and a null OVERLAPPED selects all of its I/O.
            let _ = unsafe { CancelIoEx(HANDLE(self.pipe.as_raw_handle()), None) };
            thread::sleep(Duration::from_millis(1));
        }
    }
}

#[cfg(windows)]
fn drain_diagnostics(
    mut pipe: std::process::ChildStderr,
    reader: thread::Builder,
) -> std::io::Result<DiagnosticsStop> {
    use std::os::windows::io::AsHandle;
    let handle = pipe.as_handle().try_clone_to_owned()?;
    let stopping = Arc::new(AtomicBool::new(false));
    let stopped = stopping.clone();
    let reader = reader.spawn(move || {
        let mut buffer = [0; 4096];
        while !stopped.load(Ordering::Acquire) && matches!(pipe.read(&mut buffer), Ok(1..)) {}
    })?;
    Ok(DiagnosticsStop {
        pipe: handle,
        stopping,
        reader,
    })
}

#[cfg(unix)]
fn drain_until_stopped(
    mut pipe: std::process::ChildStderr,
    stopped: std::os::unix::net::UnixStream,
) {
    use std::os::fd::AsRawFd;
    let mut sources = [pipe.as_raw_fd(), stopped.as_raw_fd()].map(|fd| libc::pollfd {
        fd,
        events: libc::POLLIN,
        revents: 0,
    });
    let mut buffer = [0; 4096];
    loop {
        // SAFETY: `sources` is a live array of two descriptors owned by this thread.
        if unsafe { libc::poll(sources.as_mut_ptr(), 2, -1) } < 0 {
            if std::io::Error::last_os_error().kind() == ErrorKind::Interrupted {
                continue;
            }
            return;
        }
        if sources[1].revents != 0 {
            return;
        }
        if sources[0].revents != 0 && !matches!(pipe.read(&mut buffer), Ok(1..)) {
            return;
        }
    }
}

#[derive(Clone)]
pub(crate) struct TunnelRoute {
    pub id: u64,
    pub request: RemoteGatewayRequest,
    pub url: Url,
}

struct ManagedTunnel {
    route: TunnelRoute,
    child: Option<SshTunnel>,
    recover: bool,
}

#[derive(Default)]
struct TunnelState {
    closing: bool,
    preparing: usize,
    next_id: u64,
    active: Option<ManagedTunnel>,
}

#[derive(Default)]
pub(crate) struct TunnelManager {
    state: Mutex<TunnelState>,
    idle: Condvar,
}

// Registration precedes spawn; shutdown waits only for owned SSH work, not
// unrelated operations queued behind an installer.
pub(crate) struct TunnelWork<'a>(&'a TunnelManager);

impl Drop for TunnelWork<'_> {
    fn drop(&mut self) {
        let mut state = self.0.state.lock().expect("tunnel state");
        state.preparing -= 1;
        self.0.idle.notify_all();
    }
}

impl TunnelManager {
    pub fn begin(&self) -> Result<TunnelWork<'_>, String> {
        let mut state = self.state.lock().expect("tunnel state");
        if state.closing {
            return Err("OpenClaw is quitting.".to_string());
        }
        state.preparing += 1;
        Ok(TunnelWork(self))
    }

    pub fn has_route(&self) -> bool {
        self.state.lock().expect("tunnel state").active.is_some()
    }

    pub fn reusable(&self, request: &RemoteGatewayRequest) -> Option<TunnelRoute> {
        let mut state = self.state.lock().expect("tunnel state");
        let active = state.active.as_mut()?;
        if active.route.request.ssh_target != request.ssh_target
            || active
                .route
                .request
                .remote_port
                .unwrap_or(DEFAULT_GATEWAY_PORT)
                != request.remote_port.unwrap_or(DEFAULT_GATEWAY_PORT)
            || request.url.as_deref().is_some_and(|url| {
                normalize_gateway_url(url).ok().as_ref() != Some(&active.route.url)
            })
            || active.child.as_mut()?.child.try_wait().ok()?.is_some()
        {
            return None;
        }
        Some(active.route.clone())
    }

    pub fn route_is_current(&self, id: u64) -> bool {
        let state = self.state.lock().expect("tunnel state");
        !state.closing
            && state
                .active
                .as_ref()
                .is_some_and(|active| active.route.id == id)
    }

    pub fn route(&self, id: u64) -> Option<TunnelRoute> {
        let state = self.state.lock().expect("tunnel state");
        state
            .active
            .as_ref()
            .filter(|active| active.route.id == id)
            .map(|active| active.route.clone())
    }

    pub fn publish(
        &self,
        child: &mut Option<SshTunnel>,
        mut route: TunnelRoute,
        replacing: Option<u64>,
        recover: bool,
    ) -> Result<TunnelRoute, String> {
        let mut state = self.state.lock().expect("tunnel state");
        if state.closing
            || replacing.is_some_and(|id| {
                !state
                    .active
                    .as_ref()
                    .is_some_and(|active| active.route.id == id)
            })
        {
            return Err("The SSH connection was superseded.".to_string());
        }
        if child.is_none() {
            let active = state
                .active
                .as_mut()
                .ok_or("The SSH connection is unavailable.")?;
            if !active
                .child
                .as_mut()
                .is_some_and(|tunnel| matches!(tunnel.child.try_wait(), Ok(None)))
            {
                return Err("The SSH connection closed. Retry the connection.".to_string());
            }
            active.route.request = route.request;
            active.recover = recover;
            return Ok(active.route.clone());
        }
        state.next_id = state.next_id.wrapping_add(1);
        route.id = state.next_id;
        let old = state.active.replace(ManagedTunnel {
            route: route.clone(),
            child: child.take(),
            recover,
        });
        // Return the retired child to the preparing worker for kill/wait.
        *child = old.and_then(|active| active.child);
        Ok(route)
    }

    pub fn exited(&self) -> Option<(TunnelRoute, bool)> {
        let mut state = self.state.lock().expect("tunnel state");
        if state.closing {
            return None;
        }
        let active = state.active.as_mut()?;
        // Only an observed child exit authorizes automatic recovery.
        if active.child.as_mut()?.child.try_wait().ok()?.is_none() {
            return None;
        }
        let child = active.child.take();
        let recover = std::mem::replace(&mut active.recover, false);
        let route = active.route.clone();
        drop(state);
        drop(child);
        Some((route, recover))
    }

    pub fn clear(&self) {
        let old = {
            let mut state = self.state.lock().expect("tunnel state");
            state.preparing += 1;
            state.active.take()
        };
        let _work = TunnelWork(self);
        drop(old);
    }

    pub fn take(&self) -> Option<SshTunnel> {
        self.state
            .lock()
            .expect("tunnel state")
            .active
            .take()
            .and_then(|active| active.child)
    }

    pub fn close(&self) {
        self.state.lock().expect("tunnel state").closing = true;
    }

    pub fn wait_closed(&self) {
        self.clear();
        let mut state = self.state.lock().expect("tunnel state");
        while state.preparing != 0 {
            state = self.idle.wait(state).expect("tunnel state");
        }
    }
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RemoteGatewayRequest {
    pub transport: String,
    pub url: Option<String>,
    pub ssh_target: Option<String>,
    pub token: Option<String>,
    pub password: Option<String>,
    pub remote_port: Option<u16>,
    pub tls_fingerprint: Option<String>,
}

pub(crate) enum RemoteConnectionSource {
    Saved,
    Submitted,
}

pub(crate) fn normalize_gateway_url(raw: &str) -> Result<Url, String> {
    let mut url = Url::parse(raw.trim()).map_err(|_| {
        "Enter a valid Gateway URL, such as https://gateway.example.com.".to_string()
    })?;
    match url.scheme() {
        "http" | "https" => {
            let scheme = if url.scheme() == "http" { "ws" } else { "wss" };
            url.set_scheme(scheme)
                .map_err(|_| "Gateway URL could not be normalized.".to_string())?;
        }
        "ws" | "wss" => {}
        _ => return Err("Gateway URL must use http://, https://, ws://, or wss://.".to_string()),
    }
    let host = url
        .host_str()
        .ok_or_else(|| "Gateway URL must include a hostname.".to_string())?;
    if !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err(
            "Gateway URL must not include credentials, query parameters, or fragments.".to_string(),
        );
    }
    if url.scheme() == "ws" && !is_private_host(host) {
        return Err(
            "Public Gateway hosts require HTTPS or WSS. Plaintext is limited to trusted local and private networks.".to_string(),
        );
    }
    Ok(url)
}

/// Node pairing follows the logical SSH endpoint, not a replacement tunnel's local port.
pub(crate) fn desktop_node_identity_scope(
    request: &RemoteGatewayRequest,
    gateway_url: &Url,
) -> Result<String, String> {
    let context = gateway_url.path().trim_end_matches('/');
    if request.transport == "ssh" {
        let (target, ssh_port) = validate_ssh_target(
            request
                .ssh_target
                .as_deref()
                .ok_or("The SSH Gateway target is missing.")?,
        )?;
        return Ok(format!(
            "ssh://{target}:{}/{remote_port}{context}",
            ssh_port.unwrap_or(22),
            remote_port = request.remote_port.unwrap_or(DEFAULT_GATEWAY_PORT)
        ));
    }
    Ok(format!(
        "{}{context}",
        gateway_url.origin().ascii_serialization()
    ))
}

pub(crate) fn is_private_host(host: &str) -> bool {
    let host = host.trim_matches(['[', ']']).to_ascii_lowercase();
    if host == "localhost" || host.ends_with(".local") || host.ends_with(".ts.net") {
        return true;
    }
    host.parse::<IpAddr>()
        .is_ok_and(|address| is_private_address(&address))
}

pub(crate) fn is_private_address(address: &IpAddr) -> bool {
    match address {
        IpAddr::V4(address) => {
            let [first, second, _, _] = address.octets();
            address.is_loopback()
                || address.is_private()
                || address.is_link_local()
                || (first == 100 && (64..=127).contains(&second))
        }
        IpAddr::V6(address) => {
            let first = address.segments()[0];
            address.is_loopback() || first & 0xfe00 == 0xfc00 || first & 0xffc0 == 0xfe80
        }
    }
}

pub(crate) fn validate_ssh_target(raw: &str) -> Result<(String, Option<u16>), String> {
    let value = raw.trim();
    let invalid = || {
        "Enter a valid SSH target such as operator@gateway.example.com or operator@host:2222."
            .to_string()
    };
    if value.is_empty()
        || value
            .chars()
            .any(|character| character.is_control() || character.is_whitespace())
        || value.starts_with('-')
        || value.matches('@').count() > 1
    {
        return Err(invalid());
    }
    let (user, host_port) = value
        .split_once('@')
        .map_or((None, value), |(user, host)| (Some(user), host));
    if user.is_some_and(|user| user.is_empty() || user.starts_with('-'))
        || host_port.is_empty()
        || host_port.starts_with('-')
    {
        return Err(invalid());
    }
    let (host, raw_port) = if let Some(bracketed) = host_port.strip_prefix('[') {
        let (host, suffix) = bracketed.split_once(']').ok_or_else(invalid)?;
        host.parse::<Ipv6Addr>().map_err(|_| invalid())?;
        let port = if suffix.is_empty() {
            None
        } else {
            Some(suffix.strip_prefix(':').ok_or_else(invalid)?)
        };
        (host, port)
    } else if host_port.matches(':').count() > 1 {
        host_port.parse::<Ipv6Addr>().map_err(|_| invalid())?;
        (host_port, None)
    } else {
        host_port
            .split_once(':')
            .map_or((host_port, None), |(host, port)| (host, Some(port)))
    };
    if host.is_empty() || host.starts_with('-') || host.contains(['[', ']', '@']) {
        return Err(invalid());
    }
    let port = raw_port
        .map(|port| {
            port.parse::<u16>()
                .ok()
                .filter(|port| *port != 0)
                .ok_or_else(invalid)
        })
        .transpose()?;
    let target = user.map_or_else(|| host.to_string(), |user| format!("{user}@{host}"));
    Ok((target, port))
}

pub(crate) fn config_path() -> Result<PathBuf, String> {
    if let Some(path) = env::var_os("OPENCLAW_CONFIG_PATH").filter(|path| !path.is_empty()) {
        return Ok(PathBuf::from(path));
    }
    let state_dir = env::var_os("OPENCLAW_STATE_DIR")
        .filter(|path| !path.is_empty())
        .map(|path| Ok(PathBuf::from(path)))
        .unwrap_or_else(|| crate::cli::openclaw_home().map_err(|error| error.to_string()))?;
    Ok(state_dir.join("openclaw.json"))
}

fn read_config(path: &Path) -> Result<Option<Value>, String> {
    let metadata = match fs::symlink_metadata(path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(format!("Could not inspect OpenClaw configuration: {error}")),
    };
    if metadata.file_type().is_symlink() || !metadata.is_file() {
        return Err("OpenClaw configuration must be a regular file, not a symlink.".to_string());
    }
    let raw = fs::read_to_string(path)
        .map_err(|error| format!("Could not read OpenClaw configuration: {error}"))?;
    let value: Value = tauri_utils::config::parse::parse_json5_value(&raw, path).map_err(|_| {
        "OpenClaw configuration is not valid JSON5. Run `openclaw doctor --fix`, then try again."
            .to_string()
    })?;
    if !value.is_object() {
        return Err("OpenClaw configuration must contain a JSON object.".to_string());
    }
    Ok(Some(value))
}

pub(crate) fn has_configured_gateway() -> Result<bool, String> {
    let Some(root) = read_config(&config_path()?)? else {
        return Ok(false);
    };
    Ok(root
        .get("gateway")
        .and_then(Value::as_object)
        .is_some_and(|gateway| !gateway.is_empty()))
}

pub(crate) fn has_saved_config() -> Result<bool, String> {
    Ok(read_config(&config_path()?)?.is_some())
}

fn valid_secret_name(value: &str) -> bool {
    let mut bytes = value.bytes();
    !value.is_empty()
        && value.len() <= 128
        && bytes.next().is_some_and(|byte| byte.is_ascii_uppercase())
        && bytes.all(|byte| byte.is_ascii_uppercase() || byte.is_ascii_digit() || byte == b'_')
}

fn valid_secret_provider(value: &str) -> bool {
    let mut bytes = value.bytes();
    !value.is_empty()
        && value.len() <= 64
        && bytes.next().is_some_and(|byte| byte.is_ascii_lowercase())
        && bytes.all(|byte| {
            byte.is_ascii_lowercase() || byte.is_ascii_digit() || matches!(byte, b'_' | b'-')
        })
}

fn file_secret(
    reference: &Map<String, Value>,
    provider: &Map<String, Value>,
) -> Result<String, ()> {
    let id = reference.get("id").and_then(Value::as_str).ok_or(())?;
    if id != "value"
        && (!id.starts_with('/')
            || id
                .split('~')
                .skip(1)
                .any(|escape| !escape.starts_with(['0', '1'])))
    {
        return Err(());
    }
    let configured_path = provider.get("path").and_then(Value::as_str).ok_or(())?;
    let path = if let Some(relative) = configured_path.strip_prefix("~/") {
        PathBuf::from(env::var_os("HOME").ok_or(())?).join(relative)
    } else {
        PathBuf::from(configured_path)
    };
    if !path.is_absolute() {
        return Err(());
    }
    let inspected = fs::symlink_metadata(&path).map_err(|_| ())?;
    if inspected.file_type().is_symlink() || !inspected.is_file() {
        return Err(());
    }
    let file = fs::File::open(&path).map_err(|_| ())?;
    let opened = file.metadata().map_err(|_| ())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if inspected.dev() != opened.dev()
            || inspected.ino() != opened.ino()
            || opened.mode() & 0o077 != 0
        {
            return Err(());
        }
        #[cfg(any(target_os = "linux", target_os = "freebsd"))]
        if opened.uid() != unsafe { libc::geteuid() } {
            return Err(());
        }
    }
    let max_bytes = provider
        .get("maxBytes")
        .map(|value| {
            value
                .as_u64()
                .filter(|limit| *limit > 0 && *limit <= 20 * 1024 * 1024)
        })
        .unwrap_or(Some(1024 * 1024))
        .ok_or(())?;
    let mut bytes = Vec::new();
    file.take(max_bytes + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| ())?;
    if bytes.len() as u64 > max_bytes {
        return Err(());
    }
    let text = std::str::from_utf8(&bytes).map_err(|_| ())?;
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    match provider
        .get("mode")
        .and_then(Value::as_str)
        .unwrap_or("json")
    {
        "singleValue" if id == "value" => Ok(text
            .strip_suffix("\r\n")
            .or_else(|| text.strip_suffix('\n'))
            .unwrap_or(text)
            .to_string()),
        "json" if id.starts_with('/') => {
            let payload: Value = serde_json::from_str(text).map_err(|_| ())?;
            payload
                .as_object()
                .and_then(|_| payload.pointer(id))
                .and_then(Value::as_str)
                .map(str::to_string)
                .ok_or(())
        }
        _ => Err(()),
    }
}

fn configured_secret(
    value: Option<&Value>,
    label: &str,
    root: &Value,
) -> Result<Option<String>, String> {
    let unavailable = || {
        format!(
            "Gateway {label} secret reference could not be resolved. Check its provider, permissions, and configured value."
        )
    };
    let reference;
    let value = match value {
        None | Some(Value::Null) => return Ok(None),
        Some(Value::String(value)) => {
            let trimmed = value.trim();
            let shorthand = trimmed
                .strip_prefix("${")
                .and_then(|name| name.strip_suffix('}'))
                .or_else(|| trimmed.strip_prefix('$'));
            let Some(id) = shorthand.filter(|name| valid_secret_name(name)) else {
                return Ok(normalize_optional(Some(value.clone())));
            };
            reference = json!({
                "source": "env",
                "provider": root.pointer("/secrets/defaults/env")
                    .and_then(Value::as_str)
                    .unwrap_or("default"),
                "id": id,
            });
            reference.as_object().ok_or_else(unavailable)?
        }
        Some(Value::Object(value)) => value,
        Some(_) => return Err(unavailable()),
    };
    let source = value
        .get("source")
        .and_then(Value::as_str)
        .ok_or_else(unavailable)?;
    let provider_name = value
        .get("provider")
        .and_then(Value::as_str)
        .or_else(|| {
            root.pointer(&format!("/secrets/defaults/{source}"))?
                .as_str()
        })
        .unwrap_or("default");
    let id = value
        .get("id")
        .and_then(Value::as_str)
        .ok_or_else(unavailable)?;
    if !valid_secret_provider(provider_name) {
        return Err(unavailable());
    }
    let provider = root
        .pointer("/secrets/providers")
        .and_then(Value::as_object)
        .and_then(|providers| providers.get(provider_name))
        .and_then(Value::as_object)
        .filter(|provider| provider.get("source").and_then(Value::as_str) == Some(source));
    match source {
        "env" => {
            if !valid_secret_name(id) {
                return Err(unavailable());
            }
            let default_provider = root
                .pointer("/secrets/defaults/env")
                .and_then(Value::as_str)
                .unwrap_or("default");
            if provider.is_none() && provider_name != default_provider {
                return Err(unavailable());
            }
            if let Some(allowlist) = provider.and_then(|provider| provider.get("allowlist")) {
                if !allowlist
                    .as_array()
                    .is_some_and(|values| values.iter().any(|allowed| allowed.as_str() == Some(id)))
                {
                    return Err(unavailable());
                }
            }
            env::var(id)
                .ok()
                .filter(|value| !value.is_empty())
                .map(Some)
                .ok_or_else(unavailable)
        }
        "file" => {
            file_secret(value, provider.ok_or_else(unavailable)?)
                .ok()
                .filter(|secret| !secret.trim().is_empty())
                .map(Some)
                .ok_or_else(unavailable)
        }
        "exec" | "store" => Err(format!(
            "Gateway {label} uses a {source} secret provider that requires the Gateway secrets runtime. Configure an environment-backed or private file-backed secret for this desktop."
        )),
        _ => Err(unavailable()),
    }
}

fn configured_tls_fingerprint(remote: &Map<String, Value>) -> Result<Option<String>, String> {
    match remote.get("tlsFingerprint") {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(value)) => normalize_tls_fingerprint(value).map(Some),
        Some(_) => Err("Gateway TLS fingerprint must be 64 hexadecimal characters.".to_string()),
    }
}

pub(crate) fn normalize_tls_fingerprint(value: &str) -> Result<String, String> {
    let value = value.trim();
    if value.len() != 64 || !value.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Err("Gateway TLS fingerprint must be 64 hexadecimal characters.".to_string());
    }
    Ok(value.to_string())
}

pub(crate) fn resolve_remote_tls_fingerprint(
    request: &mut RemoteGatewayRequest,
    gateway_url: &Url,
) -> Result<(), String> {
    if let Some(fingerprint) = &request.tls_fingerprint {
        request.tls_fingerprint = Some(normalize_tls_fingerprint(fingerprint)?);
        return Ok(());
    }
    let Some(root) = read_config(&config_path()?)? else {
        return Ok(());
    };
    let Some(remote) = root.pointer("/gateway/remote").and_then(Value::as_object) else {
        return Ok(());
    };
    let previous_url = remote
        .get("url")
        .and_then(Value::as_str)
        .map(normalize_gateway_url)
        .transpose()?;
    let same_endpoint = previous_url.as_ref() == Some(gateway_url)
        && remote
            .get("transport")
            .and_then(Value::as_str)
            .unwrap_or("direct")
            == request.transport
        && (request.transport != "ssh"
            || remote.get("sshTarget").and_then(Value::as_str) == request.ssh_target.as_deref());
    if same_endpoint {
        request.tls_fingerprint = configured_tls_fingerprint(remote)?;
    }
    Ok(())
}

pub(crate) fn load_saved_remote() -> Result<Option<RemoteGatewayRequest>, String> {
    load_saved_remote_at(&config_path()?)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RemoteSettings {
    transport: String,
    url: Option<String>,
    ssh_target: Option<String>,
    remote_port: Option<u16>,
}

pub(crate) fn saved_settings() -> Result<Option<RemoteSettings>, String> {
    saved_settings_at(&config_path()?)
}

fn saved_settings_at(path: &Path) -> Result<Option<RemoteSettings>, String> {
    let Some(root) = read_config(path)? else {
        return Ok(None);
    };
    if root.pointer("/gateway/mode").and_then(Value::as_str) != Some("remote") {
        return Ok(None);
    }
    let remote = root.pointer("/gateway/remote");
    let string = |key| {
        remote
            .and_then(|remote| remote.get(key))
            .and_then(Value::as_str)
    };
    // This is a projection, not a connection attempt. Never resolve or return
    // credentials, even when their provider is broken.
    let url = string("url").and_then(|raw| {
        let mut url = Url::parse(raw).ok()?;
        let _ = url.set_username("");
        let _ = url.set_password(None);
        url.set_query(None);
        url.set_fragment(None);
        Some(url.to_string())
    });
    Ok(Some(RemoteSettings {
        transport: string("transport").unwrap_or("direct").to_string(),
        url,
        ssh_target: string("sshTarget").map(str::to_string),
        remote_port: remote
            .and_then(|remote| remote.get("remotePort"))
            .and_then(Value::as_u64)
            .and_then(|port| u16::try_from(port).ok()),
    }))
}

fn load_saved_remote_at(path: &Path) -> Result<Option<RemoteGatewayRequest>, String> {
    let Some(root) = read_config(path)? else {
        return Ok(None);
    };
    if root.pointer("/gateway/mode").and_then(Value::as_str) != Some("remote") {
        return Ok(None);
    }
    let remote = root
        .pointer("/gateway/remote")
        .and_then(Value::as_object)
        .ok_or_else(|| {
            "Remote Gateway configuration is missing its connection settings.".to_string()
        })?;
    let url = remote
        .get("url")
        .and_then(Value::as_str)
        .ok_or_else(|| "Remote Gateway configuration is missing its URL.".to_string())?;
    let transport = remote
        .get("transport")
        .and_then(Value::as_str)
        .unwrap_or("direct")
        .to_string();
    let remote_port = remote
        .get("remotePort")
        .and_then(Value::as_u64)
        .map(|port| u16::try_from(port).map_err(|_| "Remote Gateway port is invalid.".to_string()))
        .transpose()?;
    Ok(Some(RemoteGatewayRequest {
        transport,
        url: Some(url.to_string()),
        ssh_target: remote
            .get("sshTarget")
            .and_then(Value::as_str)
            .map(str::to_string),
        token: configured_secret(remote.get("token"), "token", &root)?,
        password: configured_secret(remote.get("password"), "password", &root)?,
        remote_port,
        tls_fingerprint: configured_tls_fingerprint(remote)?,
    }))
}

fn credential_endpoint_matches(
    remote: &Map<String, Value>,
    request: &RemoteGatewayRequest,
) -> bool {
    let transport = match remote.get("transport") {
        None | Some(Value::Null) => "direct",
        Some(Value::String(transport)) => transport.as_str(),
        _ => return false,
    };
    if transport != request.transport {
        return false;
    }
    match transport {
        "direct" => {
            let old_url = remote
                .get("url")
                .and_then(Value::as_str)
                .and_then(|url| normalize_gateway_url(url).ok());
            let new_url = request
                .url
                .as_deref()
                .and_then(|url| normalize_gateway_url(url).ok());
            matches!((old_url, new_url), (Some(old), Some(new)) if old == new)
        }
        "ssh" => {
            let old_target = remote
                .get("sshTarget")
                .and_then(Value::as_str)
                .and_then(|target| validate_ssh_target(target).ok());
            let new_target = request
                .ssh_target
                .as_deref()
                .and_then(|target| validate_ssh_target(target).ok());
            let old_port = match remote.get("remotePort") {
                None | Some(Value::Null) => Some(DEFAULT_GATEWAY_PORT),
                Some(port) => port
                    .as_u64()
                    .and_then(|port| u16::try_from(port).ok())
                    .filter(|port| *port != 0),
            };
            // The allocated loopback URL is not the SSH credential endpoint.
            // An omitted SSH port preserves alias semantics, unlike explicit 22.
            matches!(
                (old_target, new_target, old_port),
                (Some(old), Some(new), Some(port))
                    if old == new && port == request.remote_port.unwrap_or(DEFAULT_GATEWAY_PORT)
            )
        }
        _ => false,
    }
}

pub(crate) fn resolve_submitted_credentials_at(
    path: &Path,
    request: &RemoteGatewayRequest,
) -> Result<RemoteGatewayRequest, String> {
    validate_request(request)?;
    let mut effective = request.clone();
    if normalize_optional(request.token.clone()).is_some() {
        effective.password = None;
        return Ok(effective);
    }
    if normalize_optional(request.password.clone()).is_some() {
        effective.token = None;
        return Ok(effective);
    }
    effective.token = None;
    effective.password = None;
    let Some(root) = read_config(path)? else {
        return Ok(effective);
    };
    if let Some(remote) = root
        .get("gateway")
        .and_then(|gateway| gateway.get("remote"))
        .and_then(Value::as_object)
        .filter(|remote| credential_endpoint_matches(remote, request))
    {
        effective.token = configured_secret(remote.get("token"), "token", &root)?;
        effective.password = configured_secret(remote.get("password"), "password", &root)?;
        validate_request(&effective)?;
    }
    Ok(effective)
}

fn ensure_private_parent(parent: &Path) -> Result<(), String> {
    if !parent.exists() {
        let mut builder = fs::DirBuilder::new();
        builder.recursive(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            builder.mode(0o700);
        }
        builder.create(parent).map_err(|error| {
            format!("Could not create OpenClaw configuration directory: {error}")
        })?;
    }
    let metadata = fs::symlink_metadata(parent)
        .map_err(|error| format!("Could not inspect OpenClaw configuration directory: {error}"))?;
    if metadata.file_type().is_symlink() || !metadata.is_dir() {
        return Err("OpenClaw configuration directory must not be a symlink.".to_string());
    }
    Ok(())
}

pub(crate) fn save_config_at(
    path: &Path,
    request: &RemoteGatewayRequest,
    gateway_url: &Url,
    source: RemoteConnectionSource,
) -> Result<(), String> {
    // Saved credentials are resolved for runtime use, not configuration replacement.
    if matches!(source, RemoteConnectionSource::Saved) {
        return Ok(());
    }
    let parent = path
        .parent()
        .ok_or_else(|| "OpenClaw configuration path has no parent directory.".to_string())?;
    ensure_private_parent(parent)?;
    let mut root = read_config(path)?.unwrap_or_else(|| json!({}));
    let root_object = root
        .as_object_mut()
        .expect("read_config admits only JSON objects");
    let gateway = root_object
        .entry("gateway")
        .or_insert_with(|| json!({}))
        .as_object_mut()
        .ok_or_else(|| "OpenClaw Gateway configuration must contain a JSON object.".to_string())?;
    gateway.insert("mode".to_string(), json!("remote"));
    let old_remote = gateway
        .get("remote")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    let same_endpoint = old_remote.get("url").and_then(Value::as_str) == Some(gateway_url.as_str())
        && old_remote.get("sshTarget").and_then(Value::as_str) == request.ssh_target.as_deref();
    let credentials = credential_endpoint_matches(&old_remote, request);
    let preserved_credentials = ["token", "password"]
        .map(|key| (key, old_remote.get(key).filter(|_| credentials).cloned()));
    let mut remote = if same_endpoint {
        old_remote
    } else {
        Map::new()
    };
    // Credential identity is independent of whole-map retention. Copy raw refs
    // across URL normalization/forward-port changes, never their resolved bytes.
    for (key, value) in preserved_credentials {
        remote.remove(key);
        if let Some(value) = value {
            remote.insert(key.to_string(), value);
        }
    }
    remote.insert("url".to_string(), json!(gateway_url.as_str()));
    remote.insert("transport".to_string(), json!(request.transport));
    if let Some(fingerprint) = &request.tls_fingerprint {
        remote.insert("tlsFingerprint".to_string(), json!(fingerprint));
    }
    if request.transport == "ssh" {
        remote.insert("sshTarget".to_string(), json!(request.ssh_target));
        remote.insert(
            "remotePort".to_string(),
            json!(request.remote_port.unwrap_or(DEFAULT_GATEWAY_PORT)),
        );
    } else {
        for key in ["sshTarget", "sshIdentity", "remotePort", "sshHostKeyPolicy"] {
            remote.remove(key);
        }
    }
    if let Some(token) = normalize_optional(request.token.clone()) {
        remote.remove("password");
        remote.insert("token".to_string(), json!(token));
    } else if let Some(password) = normalize_optional(request.password.clone()) {
        remote.remove("token");
        remote.insert("password".to_string(), json!(password));
    }
    gateway.insert("remote".to_string(), Value::Object(remote));

    let temporary = parent.join(format!(
        ".openclaw-config-{}.{}",
        std::process::id(),
        uuid::Uuid::new_v4()
    ));
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options
        .open(&temporary)
        .map_err(|error| format!("Could not prepare secure OpenClaw configuration: {error}"))?;
    let result = (|| {
        serde_json::to_writer_pretty(&mut file, &root)
            .map_err(|error| format!("Could not serialize OpenClaw configuration: {error}"))?;
        file.write_all(b"\n")
            .and_then(|()| file.sync_all())
            .map_err(|error| format!("Could not save OpenClaw configuration: {error}"))?;
        if path.exists() {
            let metadata = fs::symlink_metadata(path)
                .map_err(|error| format!("Could not verify OpenClaw configuration: {error}"))?;
            if metadata.file_type().is_symlink() || !metadata.is_file() {
                return Err("OpenClaw configuration must remain a regular file.".to_string());
            }
        }
        fs::rename(&temporary, path)
            .map_err(|error| format!("Could not replace OpenClaw configuration: {error}"))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(path, fs::Permissions::from_mode(0o600))
                .map_err(|error| format!("Could not secure OpenClaw configuration: {error}"))?;
        }
        Ok(())
    })();
    if result.is_err() {
        let _ = fs::remove_file(&temporary);
    }
    result
}

pub(crate) fn normalize_optional(value: Option<String>) -> Option<String> {
    value
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
}

pub(crate) fn validate_request(request: &RemoteGatewayRequest) -> Result<(), String> {
    if request.transport != "direct" && request.transport != "ssh" {
        return Err("Choose a direct connection or an SSH tunnel.".to_string());
    }
    if normalize_optional(request.token.clone()).is_some()
        && normalize_optional(request.password.clone()).is_some()
    {
        return Err("Enter either a Gateway token or password, not both.".to_string());
    }
    if request.remote_port == Some(0) {
        return Err("Gateway port must be between 1 and 65535.".to_string());
    }
    Ok(())
}

fn available_port(preferred: u16, target: &str) -> Result<u16, String> {
    if TcpListener::bind(("127.0.0.1", preferred)).is_ok() {
        return Ok(preferred);
    }
    let digest = Sha256::digest(target.as_bytes());
    let seed = u16::from_be_bytes([digest[0], digest[1]]);
    for offset in 0..32_u16 {
        let candidate = 49152 + (seed.wrapping_add(offset) % 16384);
        if TcpListener::bind(("127.0.0.1", candidate)).is_ok() {
            return Ok(candidate);
        }
    }
    Err("No local loopback port is available for the SSH tunnel.".to_string())
}

pub(crate) fn start_tunnel(
    request: &RemoteGatewayRequest,
    saved_url: Option<&Url>,
    cancelled: impl Fn() -> bool,
) -> Result<(SshTunnel, Url), String> {
    if cancelled() {
        return Err("The SSH connection was superseded.".to_string());
    }
    let raw_target = request
        .ssh_target
        .as_deref()
        .ok_or_else(|| "Enter the SSH host running your Gateway.".to_string())?;
    let (target, ssh_port) = validate_ssh_target(raw_target)?;
    let remote_port = request.remote_port.unwrap_or(DEFAULT_GATEWAY_PORT);
    let local_port = match saved_url.and_then(Url::port) {
        Some(port) if TcpListener::bind(("127.0.0.1", port)).is_err() => {
            return Err(format!(
                "The saved SSH Gateway port {port} is already in use. Close its other listener before reconnecting so your existing device and onboarding session remain intact."
            ));
        }
        Some(port) => port,
        None => available_port(remote_port, raw_target)?,
    };
    #[cfg(target_os = "windows")]
    let mut candidates = env::var_os("SystemRoot")
        .into_iter()
        .map(|root| PathBuf::from(root).join("System32/OpenSSH/ssh.exe"));
    #[cfg(not(target_os = "windows"))]
    let mut candidates = [PathBuf::from("/usr/bin/ssh"), PathBuf::from("/bin/ssh")].into_iter();
    let executable = candidates
        .find(|candidate| candidate.is_file())
        .ok_or_else(|| {
            "OpenSSH is not installed. Install your system's OpenSSH client.".to_string()
        })?;

    let mut command = crate::cli::host_command(executable);
    command.args([
        "-N",
        "-L",
        &format!("127.0.0.1:{local_port}:127.0.0.1:{remote_port}"),
    ]);
    if let Some(ssh_port) = ssh_port {
        command.args(["-p", &ssh_port.to_string()]);
    }
    if cancelled() {
        return Err("The SSH connection was superseded.".to_string());
    }
    for option in [
        "BatchMode=yes",
        "StrictHostKeyChecking=yes",
        "ExitOnForwardFailure=yes",
        "ConnectTimeout=5",
        "ControlMaster=no",
        "ControlPath=none",
        "ControlPersist=no",
        "ForkAfterAuthentication=no",
        "ServerAliveInterval=15",
        "ServerAliveCountMax=3",
    ] {
        command.args(["-o", option]);
    }
    let child = command
        .args(["--", &target])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|error| format!("Could not start the SSH tunnel: {error}"))?;
    let mut tunnel = SshTunnel::new(child);
    let deadline = Instant::now() + TUNNEL_READY_TIMEOUT;
    let local_address = SocketAddr::from(([127, 0, 0, 1], local_port));
    loop {
        if cancelled() {
            return Err("The SSH connection was superseded.".to_string());
        }
        if let Some(exit) = tunnel
            .child
            .try_wait()
            .map_err(|error| format!("Could not inspect SSH tunnel: {error}"))?
        {
            let mut stderr = Vec::new();
            if let Some(mut pipe) = tunnel.child.stderr.take() {
                let _ = pipe.read_to_end(&mut stderr);
            }
            let detail = crate::cli::output_tail(&stderr)
                .unwrap_or_else(|| format!("SSH exited with {exit}."));
            return Err(format!(
                "SSH connection failed: {detail}. Verify the host key and SSH key authentication."
            ));
        }
        if TcpStream::connect_timeout(&local_address, Duration::from_millis(150)).is_ok() {
            let url = Url::parse(&format!("ws://127.0.0.1:{local_port}"))
                .map_err(|_| "Could not construct local SSH tunnel URL.".to_string())?;
            tunnel.discard_diagnostics(thread::Builder::new())?;
            return Ok((tunnel, url));
        }
        if Instant::now() >= deadline {
            return Err(
                "SSH tunnel did not become ready. Verify the host and SSH key.".to_string(),
            );
        }
        thread::sleep(Duration::from_millis(75));
    }
}

pub(crate) fn dashboard_url(gateway_url: &Url) -> Result<Url, String> {
    let mut url = gateway_url.clone();
    let scheme = if gateway_url.scheme() == "wss" {
        "https"
    } else {
        "http"
    };
    url.set_scheme(scheme)
        .map_err(|_| "Could not construct the Gateway URL.".to_string())?;
    Ok(url)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::process::Command;

    fn request() -> RemoteGatewayRequest {
        RemoteGatewayRequest {
            transport: "direct".to_string(),
            url: Some("http://192.168.1.25:18789/openclaw".to_string()),
            ssh_target: None,
            token: Some("test-token".to_string()),
            password: None,
            remote_port: None,
            tls_fingerprint: None,
        }
    }

    fn isolated_path() -> std::path::PathBuf {
        std::env::temp_dir()
            .join(format!("openclaw-remote-config-{}", uuid::Uuid::new_v4()))
            .join("openclaw.json")
    }

    fn reconnect_saved_at(path: &Path) -> RemoteGatewayRequest {
        let before = fs::read(path).expect("saved config");
        let original = read_config(path).unwrap().unwrap();
        let restored = load_saved_remote_at(path)
            .expect("load saved remote")
            .expect("remote mode");
        validate_request(&restored).expect("valid saved request");
        let url = normalize_gateway_url(restored.url.as_deref().unwrap()).expect("Gateway URL");

        save_config_at(path, &restored, &url, RemoteConnectionSource::Saved)
            .expect("saved reconnect persistence");

        let saved = read_config(path).unwrap().unwrap();
        for field in ["token", "password"] {
            assert_eq!(
                saved["gateway"]["remote"].get(field),
                original["gateway"]["remote"].get(field),
                "saved reconnect must preserve the configured {field}, not its resolved value"
            );
        }
        assert_eq!(
            fs::read(path).expect("reconnected config"),
            before,
            "saved reconnect must not rewrite configuration or materialize credentials"
        );
        load_saved_remote_at(path)
            .expect("reload after reconnect")
            .expect("remote mode")
    }

    fn reconnect_submitted_at(path: &Path) -> RemoteGatewayRequest {
        let before = fs::read(path).expect("saved config");
        let original = read_config(path).unwrap().unwrap();
        let mut input = request();
        input.url = original["gateway"]["remote"]["url"]
            .as_str()
            .map(str::to_string);
        input.token = None;
        input.password = Some(" \t".to_string());
        let effective =
            resolve_submitted_credentials_at(path, &input).expect("blank Settings credentials");
        assert_eq!(fs::read(path).unwrap(), before, "resolution must not write");
        let url = normalize_gateway_url(input.url.as_deref().unwrap()).unwrap();
        save_config_at(path, &input, &url, RemoteConnectionSource::Submitted)
            .expect("persist submitted intent");
        let saved = read_config(path).unwrap().unwrap();
        for field in ["token", "password"] {
            assert_eq!(
                saved["gateway"]["remote"].get(field),
                original["gateway"]["remote"].get(field),
                "blank Settings submission must preserve the raw {field}"
            );
        }
        assert_eq!(saved.get("secrets"), original.get("secrets"));
        effective
    }

    #[test]
    fn normalizes_dashboard_and_websocket_urls_without_exposing_auth() {
        assert_eq!(
            normalize_gateway_url("https://gateway.example.com:443/openclaw")
                .expect("TLS URL")
                .as_str(),
            "wss://gateway.example.com/openclaw"
        );
        assert_eq!(
            normalize_gateway_url("http://192.168.1.25:18789/openclaw")
                .expect("private HTTP URL")
                .as_str(),
            "ws://192.168.1.25:18789/openclaw"
        );
        assert!(normalize_gateway_url("http://gateway.example.com:18789").is_err());
        let userinfo = ["user", "fixture"].join(":");
        assert!(normalize_gateway_url(&format!("https://{userinfo}@gateway.example.com")).is_err());
        assert!(normalize_gateway_url("https://gateway.example.com/?token=secret").is_err());
        assert!(normalize_gateway_url("https://gateway.example.com/#token=secret").is_err());
    }

    #[test]
    fn accepts_private_plaintext_hosts_and_rejects_public_hosts() {
        for host in [
            "127.0.0.1",
            "localhost",
            "10.0.0.7",
            "172.16.0.8",
            "192.168.0.9",
            "100.64.0.10",
            "studio.local",
            "studio.example.ts.net",
            "[::1]",
        ] {
            assert!(
                normalize_gateway_url(&format!("ws://{host}:18789")).is_ok(),
                "private host rejected: {host}"
            );
        }
        for host in ["1.2.3.4", "100.128.0.1", "public.example.com"] {
            assert!(
                normalize_gateway_url(&format!("ws://{host}:18789")).is_err(),
                "public plaintext host accepted: {host}"
            );
        }
    }

    #[test]
    fn ssh_target_accepts_optional_port_and_rejects_argument_injection() {
        assert_eq!(
            validate_ssh_target("operator@studio.example:2222").expect("target"),
            ("operator@studio.example".to_string(), Some(2222))
        );
        assert_eq!(
            validate_ssh_target("studio.local").expect("target"),
            ("studio.local".to_string(), None)
        );
        for target in [
            "",
            "-oProxyCommand=touch",
            "operator@-unsafe",
            "operator@studio -oProxyCommand=no",
            "operator@@studio",
            "operator@studio:0",
            "operator@studio:65536",
            "operator@[2001:db8::beef",
            "operator@2001:db8::beef]",
            "operator@[studio]:22",
            "operator@[2001:db8::beef]:",
            "operator@[2001:db8::beef]:0",
            "operator@[2001:db8::beef]:65536",
            "operator@2001:db8::invalid",
            "operator@studio\n-oControlPath=bad",
        ] {
            assert!(
                validate_ssh_target(target).is_err(),
                "unsafe SSH target accepted: {target:?}"
            );
        }
    }

    #[test]
    fn canonical_remote_config_preserves_unrelated_state_and_replaces_old_auth() {
        let path = isolated_path();
        fs::create_dir_all(path.parent().unwrap()).expect("test directory");
        fs::write(
            &path,
            r#"{"agents":{"defaults":{"workspace":"keep"}},"gateway":{"bind":"loopback","remote":{"url":"ws://127.0.0.1:9","password":"retire"}}}"#,
        )
        .expect("existing config");
        let input = request();
        let url = normalize_gateway_url(input.url.as_deref().unwrap()).expect("gateway URL");

        save_config_at(&path, &input, &url, RemoteConnectionSource::Submitted)
            .expect("persist config");

        let saved: serde_json::Value =
            serde_json::from_slice(&fs::read(&path).expect("config")).expect("JSON config");
        assert_eq!(saved["agents"]["defaults"]["workspace"], "keep");
        assert_eq!(saved["gateway"]["bind"], "loopback");
        assert_eq!(saved["gateway"]["mode"], "remote");
        assert_eq!(saved["gateway"]["remote"]["transport"], "direct");
        assert_eq!(saved["gateway"]["remote"]["url"], url.as_str());
        assert_eq!(saved["gateway"]["remote"]["token"], "test-token");
        assert!(saved["gateway"]["remote"].get("password").is_none());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                fs::metadata(&path)
                    .expect("config metadata")
                    .permissions()
                    .mode()
                    & 0o777,
                0o600
            );
        }
        fs::remove_dir_all(path.parent().unwrap()).expect("cleanup");
    }

    #[cfg(unix)]
    #[test]
    fn canonical_config_refuses_symlinks_without_touching_their_target() {
        use std::os::unix::fs::symlink;

        let path = isolated_path();
        fs::create_dir_all(path.parent().unwrap()).expect("test directory");
        let target = path.parent().unwrap().join("private.json");
        fs::write(&target, "do not modify").expect("target");
        symlink(&target, &path).expect("symlink");
        let input = request();
        let url = normalize_gateway_url(input.url.as_deref().unwrap()).expect("gateway URL");

        assert!(save_config_at(&path, &input, &url, RemoteConnectionSource::Submitted).is_err());
        assert_eq!(
            fs::read_to_string(&target).expect("target"),
            "do not modify"
        );
        fs::remove_dir_all(path.parent().unwrap()).expect("cleanup");
    }

    #[test]
    fn dashboard_url_preserves_gateway_path_without_credentials() {
        let url = normalize_gateway_url("wss://gateway.example.com/openclaw").expect("URL");
        let dashboard = dashboard_url(&url).expect("dashboard");
        assert_eq!(dashboard.scheme(), "https");
        assert_eq!(dashboard.path(), "/openclaw");
        assert_eq!(dashboard.query(), None);
        assert_eq!(dashboard.fragment(), None);
    }

    #[test]
    fn saved_remote_connection_reloads_without_requiring_a_local_cli() {
        for field in ["token", "password"] {
            let path = isolated_path();
            let mut input = request();
            input.token = (field == "token").then(|| "fixture-literal-token".to_string());
            input.password = (field == "password").then(|| "fixture-literal-password".to_string());
            let url = normalize_gateway_url(input.url.as_deref().unwrap()).expect("gateway URL");
            save_config_at(&path, &input, &url, RemoteConnectionSource::Submitted)
                .expect("persist remote config");

            let restored = reconnect_saved_at(&path);

            assert_eq!(restored.transport, "direct");
            assert_eq!(restored.url.as_deref(), Some(url.as_str()));
            assert_eq!(restored.token, input.token);
            assert_eq!(restored.password, input.password);
            for mode in ["local", "remote"] {
                let mut config = read_config(&path).unwrap().unwrap();
                config["gateway"]["mode"] = json!(mode);
                fs::write(&path, config.to_string()).unwrap();
                let effective = reconnect_submitted_at(&path);
                assert_eq!(effective.token, input.token);
                assert_eq!(effective.password, input.password);
            }
            fs::remove_dir_all(path.parent().unwrap()).expect("cleanup");
        }
    }

    #[test]
    fn saved_remote_connection_preserves_certificate_fingerprint() {
        let path = isolated_path();
        fs::create_dir_all(path.parent().unwrap()).expect("test directory");
        let fingerprint = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
        fs::write(
            &path,
            json!({
                "gateway": {
                    "mode": "remote",
                    "remote": {
                        "transport": "direct",
                        "url": "wss://gateway.example.com/",
                        "tlsFingerprint": fingerprint,
                    },
                },
            })
            .to_string(),
        )
        .expect("pinned configuration");

        let restored = load_saved_remote_at(&path)
            .expect("load pinned Gateway")
            .expect("remote mode");
        let serialized = serde_json::to_value(restored).expect("serialize restored request");

        assert_eq!(serialized["tlsFingerprint"], fingerprint);
        let mut input = request();
        input.url = Some("https://gateway.example.com/".to_string());
        let url = normalize_gateway_url(input.url.as_deref().unwrap()).expect("pinned URL");
        save_config_at(&path, &input, &url, RemoteConnectionSource::Submitted)
            .expect("same-endpoint submission");
        let saved: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        assert_eq!(saved["gateway"]["remote"]["tlsFingerprint"], fingerprint);
        fs::remove_dir_all(path.parent().unwrap()).expect("cleanup");
    }

    #[test]
    fn submitted_credentials_follow_endpoint_identity_not_remote_map_retention() {
        for (name, old, submitted, same_credentials, retain_map) in [
            (
                "direct HTTP normalization",
                json!({"url": "ws://127.0.0.1:18789/openclaw"}),
                json!({"transport": "direct", "url": "http://127.0.0.1:18789/openclaw"}),
                true,
                true,
            ),
            (
                "direct host and default port normalization",
                json!({"url": "https://GATEWAY.example.com:443/openclaw"}),
                json!({"transport": "direct", "url": "wss://gateway.example.com/openclaw"}),
                true,
                false,
            ),
            (
                "direct path change",
                json!({"url": "wss://gateway.example.com/openclaw"}),
                json!({"transport": "direct", "url": "wss://gateway.example.com/other"}),
                false,
                false,
            ),
            (
                "direct host change",
                json!({"url": "wss://gateway.example.com/openclaw"}),
                json!({"transport": "direct", "url": "wss://other.example.com/openclaw"}),
                false,
                false,
            ),
            (
                "direct port change",
                json!({"url": "ws://127.0.0.1:18789/openclaw"}),
                json!({"transport": "direct", "url": "ws://127.0.0.1:18790/openclaw"}),
                false,
                false,
            ),
            (
                "direct scheme change",
                json!({"url": "ws://127.0.0.1:18789/openclaw"}),
                json!({"transport": "direct", "url": "wss://127.0.0.1:18789/openclaw"}),
                false,
                false,
            ),
            (
                "malformed saved URL",
                json!({"url": "not a URL"}),
                json!({"transport": "direct", "url": "ws://127.0.0.1:18789/openclaw"}),
                false,
                false,
            ),
            (
                "transport change with retained legacy map",
                json!({"transport": "direct", "url": "ws://127.0.0.1:18789/", "sshTarget": "fixture"}),
                json!({"transport": "ssh", "url": "ws://127.0.0.1:18789/", "sshTarget": "fixture"}),
                false,
                true,
            ),
            (
                "malformed transport with retained legacy map",
                json!({"transport": 1, "url": "ws://127.0.0.1:18789/"}),
                json!({"transport": "direct", "url": "ws://127.0.0.1:18789/"}),
                false,
                true,
            ),
            (
                "SSH forward port change",
                json!({"transport": "ssh", "url": "ws://127.0.0.1:18789/", "sshTarget": "fixture"}),
                json!({"transport": "ssh", "url": "ws://127.0.0.1:49153/", "sshTarget": "fixture", "remotePort": 18789}),
                true,
                false,
            ),
            (
                "SSH target normalization",
                json!({"transport": "ssh", "url": "ws://127.0.0.1:18789/", "sshTarget": "operator@fixture:2222"}),
                json!({"transport": "ssh", "url": "ws://127.0.0.1:18789/", "sshTarget": " operator@fixture:2222 "}),
                true,
                false,
            ),
            (
                "SSH target change",
                json!({"transport": "ssh", "url": "ws://127.0.0.1:18789/", "sshTarget": "fixture"}),
                json!({"transport": "ssh", "url": "ws://127.0.0.1:18789/", "sshTarget": "other"}),
                false,
                false,
            ),
            (
                "SSH omitted port is not explicit 22",
                json!({"transport": "ssh", "url": "ws://127.0.0.1:18789/", "sshTarget": "fixture"}),
                json!({"transport": "ssh", "url": "ws://127.0.0.1:18789/", "sshTarget": "fixture:22"}),
                false,
                false,
            ),
            (
                "SSH explicit port change",
                json!({"transport": "ssh", "url": "ws://127.0.0.1:18789/", "sshTarget": "fixture:2222"}),
                json!({"transport": "ssh", "url": "ws://127.0.0.1:18789/", "sshTarget": "fixture:2223"}),
                false,
                false,
            ),
            (
                "SSH Gateway port change with retained legacy map",
                json!({"transport": "ssh", "url": "ws://127.0.0.1:18789/", "sshTarget": "fixture", "remotePort": 18789}),
                json!({"transport": "ssh", "url": "ws://127.0.0.1:18789/", "sshTarget": "fixture", "remotePort": 18790}),
                false,
                true,
            ),
            (
                "SSH malformed saved port",
                json!({"transport": "ssh", "url": "ws://127.0.0.1:18789/", "sshTarget": "fixture", "remotePort": 65536}),
                json!({"transport": "ssh", "url": "ws://127.0.0.1:18789/", "sshTarget": "fixture"}),
                false,
                true,
            ),
            (
                "SSH malformed saved target",
                json!({"transport": "ssh", "url": "ws://127.0.0.1:18789/", "sshTarget": "-unsafe"}),
                json!({"transport": "ssh", "url": "ws://127.0.0.1:18789/", "sshTarget": "fixture"}),
                false,
                false,
            ),
        ] {
            for field in ["token", "password"] {
                let path = isolated_path();
                fs::create_dir_all(path.parent().unwrap()).unwrap();
                let fingerprint = "ab".repeat(32);
                let mut config = json!({
                    "agents": {"defaults": {"workspace": "keep"}},
                    "gateway": {"mode": "local", "bind": "loopback", "remote": old},
                });
                let remote = &mut config["gateway"]["remote"];
                remote[field] = json!("fixture-endpoint-secret");
                remote["tlsFingerprint"] = json!(fingerprint);
                remote["retainedExtra"] = json!({"keep": true});
                fs::write(&path, config.to_string()).unwrap();
                let input: RemoteGatewayRequest =
                    serde_json::from_value(submitted.clone()).unwrap();
                let effective = resolve_submitted_credentials_at(&path, &input).unwrap();
                let effective = serde_json::to_value(effective).unwrap();
                for credential in ["token", "password"] {
                    assert_eq!(
                        effective[credential].as_str(),
                        (same_credentials && field == credential)
                            .then_some("fixture-endpoint-secret"),
                        "{name}: runtime {credential}"
                    );
                }
                let url = normalize_gateway_url(input.url.as_deref().unwrap()).unwrap();
                save_config_at(&path, &input, &url, RemoteConnectionSource::Submitted).unwrap();
                let saved = read_config(&path).unwrap().unwrap();
                let remote = &saved["gateway"]["remote"];
                assert_eq!(
                    remote.get(field).and_then(Value::as_str),
                    same_credentials.then_some("fixture-endpoint-secret"),
                    "{name}: persisted credential"
                );
                let opposite = if field == "token" {
                    "password"
                } else {
                    "token"
                };
                assert!(
                    remote.get(opposite).is_none(),
                    "{name}: opposite credential"
                );
                assert_eq!(remote.get("retainedExtra").is_some(), retain_map, "{name}");
                assert_eq!(
                    remote.get("tlsFingerprint").and_then(Value::as_str),
                    retain_map.then_some(fingerprint.as_str()),
                    "{name}: existing TLS retention"
                );
                assert_eq!(saved["agents"], config["agents"]);
                assert_eq!(saved["gateway"]["bind"], "loopback");
                fs::remove_dir_all(path.parent().unwrap()).unwrap();
            }
        }
    }

    #[test]
    fn submitted_replacement_bypasses_broken_refs_and_retires_the_opposite_credential() {
        for field in ["token", "password"] {
            let path = isolated_path();
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            let broken = json!({"source": "file", "provider": "missing", "id": "value"});
            let config = json!({
                "gateway": {
                    "mode": "local",
                    "remote": {
                        "url": "ws://127.0.0.1:18789/",
                        "token": broken,
                        "password": broken,
                    },
                },
            });
            fs::write(&path, config.to_string()).unwrap();
            let mut input = request();
            input.url = Some("ws://127.0.0.1:18789/".to_string());
            input.token = None;
            assert!(resolve_submitted_credentials_at(&path, &input).is_err());
            input.token = (field == "token").then(|| "fixture-replacement".to_string());
            input.password = (field == "password").then(|| "fixture-replacement".to_string());
            let effective = resolve_submitted_credentials_at(&path, &input).unwrap();
            assert_eq!(effective.token, input.token);
            assert_eq!(effective.password, input.password);
            let url = normalize_gateway_url(input.url.as_deref().unwrap()).unwrap();
            save_config_at(&path, &input, &url, RemoteConnectionSource::Submitted).unwrap();
            let saved = read_config(&path).unwrap().unwrap();
            assert_eq!(saved["gateway"]["remote"][field], "fixture-replacement");
            let opposite = if field == "token" {
                "password"
            } else {
                "token"
            };
            assert!(saved["gateway"]["remote"].get(opposite).is_none());

            fs::write(&path, config.to_string()).unwrap();
            input.url = Some("ws://127.0.0.1:18790/".to_string());
            input.token = None;
            input.password = None;
            let effective = resolve_submitted_credentials_at(&path, &input)
                .expect("a changed endpoint must not resolve old refs");
            assert!(effective.token.is_none());
            assert!(effective.password.is_none());
            let url = normalize_gateway_url(input.url.as_deref().unwrap()).unwrap();
            save_config_at(&path, &input, &url, RemoteConnectionSource::Submitted).unwrap();
            let saved = read_config(&path).unwrap().unwrap();
            assert!(saved["gateway"]["remote"].get("token").is_none());
            assert!(saved["gateway"]["remote"].get("password").is_none());
            fs::remove_dir_all(path.parent().unwrap()).unwrap();
        }
    }

    #[cfg(any(target_os = "linux", target_os = "freebsd"))]
    #[test]
    #[ignore = "requires root in a disposable Linux or FreeBSD guest"]
    fn saved_remote_file_credentials_reject_foreign_owners() {
        use std::os::unix::fs::{chown, DirBuilderExt, MetadataExt, PermissionsExt};

        // Root can read a foreign-owned 0600 file, so rejection proves the owner
        // check rather than an unrelated filesystem access failure.
        assert_eq!(
            unsafe { libc::geteuid() },
            0,
            "requires a disposable root guest"
        );
        struct FixtureDirectory(PathBuf);
        impl Drop for FixtureDirectory {
            fn drop(&mut self) {
                let _ = fs::remove_dir_all(&self.0);
            }
        }

        for field in ["token", "password"] {
            let path = isolated_path();
            let directory = FixtureDirectory(path.parent().unwrap().to_path_buf());
            fs::DirBuilder::new()
                .mode(0o700)
                .create(&directory.0)
                .unwrap();
            let secret_path = directory.0.join("gateway-secret");
            let payload = "fixture-owner-secret";
            fs::write(&secret_path, payload).unwrap();
            fs::set_permissions(&secret_path, fs::Permissions::from_mode(0o600)).unwrap();
            let mut config = json!({
                "secrets": { "providers": { "gatewayfile": {
                    "source": "file", "path": secret_path, "mode": "singleValue",
                }}},
                "gateway": { "mode": "remote", "remote": {
                    "url": "ws://127.0.0.1:18789",
                }},
            });
            config["gateway"]["remote"][field] =
                json!({ "source": "file", "provider": "gatewayfile", "id": "value" });
            fs::write(&path, config.to_string()).unwrap();
            let config_before = fs::read(&path).unwrap();
            let own = reconnect_saved_at(&path);
            assert_eq!(serde_json::to_value(own).unwrap()[field], payload);

            let original = fs::metadata(&secret_path).unwrap();
            chown(&secret_path, Some(1), None).unwrap();
            let foreign = fs::metadata(&secret_path).unwrap();
            assert_eq!(foreign.uid(), 1);
            assert_eq!(
                (foreign.dev(), foreign.ino()),
                (original.dev(), original.ino())
            );
            assert_eq!(foreign.mode() & 0o777, 0o600);
            assert_eq!(fs::read_to_string(&secret_path).unwrap(), payload);
            let error = load_saved_remote_at(&path)
                .err()
                .expect("reject foreign owner");
            assert!(error.contains(&format!(
                "Gateway {field} secret reference could not be resolved"
            )));
            assert!(!error.contains(payload));
            assert_eq!(fs::read(&path).unwrap(), config_before);

            chown(&secret_path, Some(0), None).unwrap();
            let restored = reconnect_saved_at(&path);
            assert_eq!(serde_json::to_value(restored).unwrap()[field], payload);
        }
    }

    #[cfg(unix)]
    #[test]
    fn saved_remote_file_credentials_survive_reconnect_and_rotation() {
        use std::os::unix::fs::PermissionsExt;

        for field in ["token", "password"] {
            for (mode, id, payload, rotated_payload, expected, rotated_expected) in [
                (
                    "singleValue",
                    "value",
                    "  fixture-file-secret  \n",
                    "  fixture-rotated-secret  \n",
                    "  fixture-file-secret  ",
                    "  fixture-rotated-secret  ",
                ),
                (
                    "json",
                    "/gateway~1auth/secret~0value",
                    r#"{"gateway/auth":{"secret~value":"fixture-file-secret"}}"#,
                    r#"{"gateway/auth":{"secret~value":"fixture-rotated-secret"}}"#,
                    "fixture-file-secret",
                    "fixture-rotated-secret",
                ),
            ] {
                let path = isolated_path();
                fs::create_dir_all(path.parent().unwrap()).expect("test directory");
                let secret_path = path.parent().unwrap().join("gateway-secret");
                fs::write(&secret_path, payload).expect("secret fixture");
                fs::set_permissions(&secret_path, fs::Permissions::from_mode(0o600))
                    .expect("private secret fixture");
                let reference = json!({ "source": "file", "provider": "gatewayfile", "id": id });
                let mut config = json!({
                    "secrets": {
                        "providers": {
                            "gatewayfile": {
                                "source": "file",
                                "path": secret_path,
                                "mode": mode,
                            },
                        },
                    },
                    "gateway": {
                        "mode": "remote",
                        "remote": {
                            "transport": "direct",
                            "url": "ws://127.0.0.1:18789/openclaw",
                        },
                    },
                });
                config["gateway"]["remote"][field] = reference.clone();
                fs::write(&path, config.to_string()).expect("file-backed remote config");

                for (payload, expected) in
                    [(payload, expected), (rotated_payload, rotated_expected)]
                {
                    fs::write(&secret_path, payload).expect("rotate secret fixture");
                    let restored = reconnect_saved_at(&path);
                    assert_eq!(serde_json::to_value(restored).unwrap()[field], expected);
                    let mut noncanonical = config.clone();
                    noncanonical["gateway"]["remote"]["url"] =
                        json!("http://127.0.0.1:18789/openclaw");
                    fs::write(&path, noncanonical.to_string()).unwrap();
                    let effective = reconnect_submitted_at(&path);
                    assert_eq!(serde_json::to_value(effective).unwrap()[field], expected);
                    let raw = fs::read_to_string(&path).expect("saved config");
                    let saved: Value = serde_json::from_str(&raw).expect("JSON config");
                    assert_eq!(saved["gateway"]["remote"][field], reference);
                    assert!(
                        !raw.contains(expected),
                        "resolved secret must stay out of config"
                    );
                }

                let mut ssh_config = config.clone();
                ssh_config["gateway"]["remote"]["transport"] = json!("ssh");
                ssh_config["gateway"]["remote"]["sshTarget"] = json!("fixture");
                fs::write(&path, ssh_config.to_string()).unwrap();
                let mut input = request();
                input.transport = "ssh".to_string();
                input.ssh_target = Some("fixture".to_string());
                input.url = Some("ws://127.0.0.1:49153/openclaw".to_string());
                input.token = None;
                let effective = resolve_submitted_credentials_at(&path, &input).unwrap();
                assert_eq!(
                    serde_json::to_value(effective).unwrap()[field],
                    rotated_expected
                );
                let forwarded = normalize_gateway_url(input.url.as_deref().unwrap()).unwrap();
                save_config_at(&path, &input, &forwarded, RemoteConnectionSource::Submitted)
                    .expect("persist a new forward port without materializing the ref");
                let raw = fs::read_to_string(&path).unwrap();
                let saved: Value = serde_json::from_str(&raw).unwrap();
                assert_eq!(saved["gateway"]["remote"][field], reference);
                assert_eq!(saved["secrets"], config["secrets"]);
                assert!(!raw.contains(rotated_expected));
                fs::write(&path, config.to_string()).unwrap();

                fs::set_permissions(&secret_path, fs::Permissions::from_mode(0o644))
                    .expect("insecure secret fixture");
                assert!(load_saved_remote_at(&path).is_err());
                assert_eq!(read_config(&path).unwrap().unwrap(), config);
                let before_settings = fs::read(&path).expect("saved bytes");
                let settings = serde_json::to_value(saved_settings_at(&path).unwrap().unwrap())
                    .expect("credential-free settings");
                assert_eq!(settings["url"], config["gateway"]["remote"]["url"]);
                assert!(settings.get("token").is_none());
                assert!(settings.get("password").is_none());
                assert!(settings.get("secrets").is_none());
                assert_eq!(fs::read(&path).unwrap(), before_settings);

                // Explicit submission replaces the ref even when the value matches its last resolution.
                let mut input = request();
                input.url = Some("ws://127.0.0.1:18789/openclaw".to_string());
                input.token = (field == "token").then(|| "fixture-rotated-secret".to_string());
                input.password =
                    (field == "password").then(|| "fixture-rotated-secret".to_string());
                let effective = resolve_submitted_credentials_at(&path, &input)
                    .expect("explicit replacement must not resolve the broken ref");
                assert_eq!(effective.token, input.token);
                assert_eq!(effective.password, input.password);
                let url = normalize_gateway_url(input.url.as_deref().unwrap()).unwrap();
                save_config_at(&path, &input, &url, RemoteConnectionSource::Submitted)
                    .expect("explicit credential replacement");
                let saved = read_config(&path).unwrap().unwrap();
                assert_eq!(saved["gateway"]["remote"][field], "fixture-rotated-secret");
                let reloaded = load_saved_remote_at(&path).unwrap().unwrap();
                assert_eq!(
                    serde_json::to_value(reloaded).unwrap()[field],
                    "fixture-rotated-secret"
                );
                fs::remove_dir_all(path.parent().unwrap()).expect("cleanup");
            }
        }
    }

    #[test]
    fn saved_remote_env_credentials_survive_reconnect_and_rotation() {
        const CONFIG_PATH: &str = "OPENCLAW_TEST_REMOTE_CONFIG_PATH";
        const CREDENTIAL: &str = "OPENCLAW_TEST_REMOTE_CREDENTIAL";
        const UNAVAILABLE: &str = "OPENCLAW_TEST_REMOTE_UNAVAILABLE";
        if let Some(path) = env::var_os(CONFIG_PATH) {
            let path = PathBuf::from(path);
            let config = read_config(&path).unwrap().unwrap();
            let before = fs::read(&path).unwrap();
            if env::var_os(UNAVAILABLE).is_some() {
                assert!(load_saved_remote_at(&path).is_err());
                let mut input = request();
                input.url = config["gateway"]["remote"]["url"]
                    .as_str()
                    .map(str::to_string);
                input.token = None;
                assert!(resolve_submitted_credentials_at(&path, &input).is_err());
            } else {
                let expected = env::var(CREDENTIAL).expect("child credential");
                let restored = reconnect_saved_at(&path);
                for (field, value) in [("token", restored.token), ("password", restored.password)] {
                    let configured = config["gateway"]["remote"].get(field).is_some();
                    assert_eq!(value.as_deref(), configured.then_some(expected.as_str()));
                }
                assert!(!fs::read_to_string(&path).unwrap().contains(&expected));
            }
            assert_eq!(fs::read(&path).unwrap(), before);
            if env::var_os(UNAVAILABLE).is_none() {
                let expected = env::var(CREDENTIAL).expect("child credential");
                let effective = reconnect_submitted_at(&path);
                for (field, value) in [("token", effective.token), ("password", effective.password)]
                {
                    let configured = config["gateway"]["remote"].get(field).is_some();
                    assert_eq!(value.as_deref(), configured.then_some(expected.as_str()));
                }
                assert!(!fs::read_to_string(&path).unwrap().contains(&expected));
            }
            return;
        }

        let test_name = thread::current()
            .name()
            .expect("named test thread")
            .to_string();
        for field in ["token", "password"] {
            for reference in [
                json!({ "source": "env", "provider": "gatewayenv", "id": CREDENTIAL }),
                json!(format!("${{{CREDENTIAL}}}")),
                json!(format!("${CREDENTIAL}")),
            ] {
                let path = isolated_path();
                fs::create_dir_all(path.parent().unwrap()).expect("test directory");
                let mut config = json!({
                    "secrets": {
                        "defaults": { "env": "gatewayenv" },
                        "providers": {
                            "gatewayenv": { "source": "env", "allowlist": [CREDENTIAL] },
                        },
                    },
                    "gateway": {
                        "mode": "remote",
                        "remote": { "url": "ws://127.0.0.1:18789" },
                    },
                });
                config["gateway"]["remote"][field] = reference.clone();
                fs::write(&path, config.to_string()).expect("environment-backed remote config");

                // Child processes give each relaunch its own environment without mutating other tests.
                let mut command = Command::new(env::current_exe().expect("test binary"));
                command
                    .args(["--exact", &test_name, "--nocapture"])
                    .env(CONFIG_PATH, &path)
                    .env_remove(UNAVAILABLE);
                for value in ["  fixture-env-secret  ", "  fixture-rotated-env-secret  "] {
                    let output = command
                        .env(CREDENTIAL, value)
                        .output()
                        .expect("reconnect child");
                    assert!(
                        output.status.success(),
                        "environment-backed reconnect failed: {}{}",
                        String::from_utf8_lossy(&output.stdout),
                        String::from_utf8_lossy(&output.stderr)
                    );
                    assert_eq!(
                        read_config(&path).unwrap().unwrap()["gateway"]["remote"][field],
                        reference
                    );
                }
                let output = command
                    .env(UNAVAILABLE, "1")
                    .env_remove(CREDENTIAL)
                    .output()
                    .expect("unresolved ref child");
                assert!(
                    output.status.success(),
                    "missing environment ref must fail closed: {}{}",
                    String::from_utf8_lossy(&output.stdout),
                    String::from_utf8_lossy(&output.stderr)
                );

                config["secrets"]["providers"]["gatewayenv"]["allowlist"] = json!([]);
                fs::write(&path, config.to_string()).expect("restricted environment provider");
                let output = command
                    .env(CREDENTIAL, "fixture-env-secret")
                    .output()
                    .expect("disallowed ref child");
                assert!(
                    output.status.success(),
                    "disallowed environment ref must fail closed: {}{}",
                    String::from_utf8_lossy(&output.stdout),
                    String::from_utf8_lossy(&output.stderr)
                );
                fs::remove_dir_all(path.parent().unwrap()).expect("cleanup");
            }
        }
    }

    #[cfg(unix)]
    #[test]
    fn owned_child_exit_is_reported_once_and_replacement_does_not_churn() {
        fn pending_child() -> (Option<SshTunnel>, std::process::ChildStdin) {
            let mut child = Command::new("/bin/cat")
                .stdin(Stdio::piped())
                .stdout(Stdio::null())
                .spawn()
                .expect("owned child");
            let input = child.stdin.take().expect("child input");
            (Some(SshTunnel::new(child)), input)
        }
        fn exit(manager: &TunnelManager) -> (TunnelRoute, bool) {
            let deadline = Instant::now() + Duration::from_secs(5);
            loop {
                if let Some(event) = manager.exited() {
                    return event;
                }
                assert!(
                    Instant::now() < deadline,
                    "owned child exit was not observed"
                );
                thread::sleep(Duration::from_millis(10));
            }
        }

        let manager = TunnelManager::default();
        let work = manager.begin().expect("register preparation");
        let url = Url::parse("ws://127.0.0.1:18789").unwrap();
        let route = TunnelRoute {
            id: 0,
            request: request(),
            url: url.clone(),
        };
        let (mut child, input) = pending_child();
        let first = manager
            .publish(&mut child, route, None, true)
            .expect("publish initial child");
        assert!(child.is_none());
        assert!(
            manager.exited().is_none(),
            "live child must not authorize recovery"
        );
        drop(input);
        let (dead, recover) = exit(&manager);
        assert_eq!(dead.id, first.id);
        assert!(recover);
        assert!(
            manager.exited().is_none(),
            "one child exit must queue only once"
        );

        let (mut replacement, input) = pending_child();
        let second = manager
            .publish(&mut replacement, dead, Some(first.id), false)
            .expect("publish replacement");
        assert!(!manager.route_is_current(first.id));
        assert_eq!(second.url, url);
        drop(input);
        let (dead, recover) = exit(&manager);
        assert_eq!(dead.id, second.id);
        assert!(!recover, "a failed replacement must require explicit Retry");
        assert!(manager.exited().is_none());

        let (mut stale, _input) = pending_child();
        assert!(manager
            .publish(&mut stale, dead, Some(first.id), true)
            .is_err());
        assert!(
            stale.is_some(),
            "cancelled child must return to its preparing owner"
        );
        drop(stale);
        drop(work);
        manager.close();
        assert!(manager.begin().is_err(), "shutdown must exclude new spawns");
        manager.wait_closed();
        assert!(!manager.has_route());
    }

    #[test]
    fn shutdown_ack_waits_for_preparing_ssh_owner() {
        use std::sync::{mpsc, Arc};
        let manager = Arc::new(TunnelManager::default());
        let work = manager.begin().expect("in-flight SSH preparation");
        manager.close();
        let (started_tx, started_rx) = mpsc::channel();
        let (done_tx, done_rx) = mpsc::channel();
        let closing = Arc::clone(&manager);
        let waiter = thread::spawn(move || {
            started_tx.send(()).unwrap();
            closing.wait_closed();
            done_tx.send(()).unwrap();
        });
        started_rx.recv_timeout(Duration::from_secs(5)).unwrap();
        assert!(done_rx.try_recv().is_err());
        drop(work);
        done_rx
            .recv_timeout(Duration::from_secs(5))
            .expect("SSH shutdown acknowledgement");
        waiter.join().unwrap();
    }

    fn existing_json5_config(path: &Path) {
        fs::create_dir_all(path.parent().unwrap()).expect("test directory");
        fs::write(
            path,
            r#"{
              // Operators may annotate the canonical JSON5 configuration.
              agents: { defaults: { workspace: 'keep-this-workspace', }, },
              gateway: {
                mode: 'remote',
                remote: {
                  url: 'ws://127.0.0.1:18789',
                  token: 'existing-fixture-token', /* trailing commas are valid */
                },
              },
            }"#,
        )
        .expect("existing JSON5 configuration");
    }

    #[test]
    fn saved_remote_config_accepts_documented_json5_syntax() {
        let path = isolated_path();
        existing_json5_config(&path);

        let restored = reconnect_saved_at(&path);

        assert_eq!(restored.url.as_deref(), Some("ws://127.0.0.1:18789"));
        assert_eq!(restored.token.as_deref(), Some("existing-fixture-token"));
        fs::remove_dir_all(path.parent().unwrap()).expect("cleanup");
    }

    #[test]
    fn remote_config_updates_preserve_unrelated_json5_settings() {
        let path = isolated_path();
        existing_json5_config(&path);
        let input = request();
        let url = normalize_gateway_url(input.url.as_deref().unwrap()).expect("Gateway URL");

        save_config_at(&path, &input, &url, RemoteConnectionSource::Submitted)
            .expect("update documented JSON5 configuration");

        let saved: Value = serde_json::from_slice(&fs::read(&path).expect("config"))
            .expect("changed config is canonically rewritten as JSON");
        assert_eq!(
            saved["agents"]["defaults"]["workspace"],
            "keep-this-workspace"
        );
        assert_eq!(saved["gateway"]["remote"]["url"], url.as_str());
        assert_eq!(saved["gateway"]["remote"]["token"], "test-token");
        fs::remove_dir_all(path.parent().unwrap()).expect("cleanup");
    }

    #[test]
    fn rejects_conflicting_credentials_and_zero_gateway_ports() {
        let mut input = request();
        input.password = Some("fixture-password".to_string());
        assert!(validate_request(&input).is_err());

        input.password = None;
        input.remote_port = Some(0);
        assert!(validate_request(&input).is_err());

        input.remote_port = None;
        input.transport = "proxy".to_string();
        assert!(validate_request(&input).is_err());
    }

    #[test]
    fn ssh_config_keeps_the_exact_stable_local_endpoint_across_relaunch() {
        let path = isolated_path();
        let mut input = request();
        input.transport = "ssh".to_string();
        input.url = None;
        input.ssh_target = Some("operator@studio.example:2222".to_string());
        input.remote_port = Some(19789);
        let stable_url = Url::parse("ws://127.0.0.1:50420").expect("tunnel URL");
        save_config_at(
            &path,
            &input,
            &stable_url,
            RemoteConnectionSource::Submitted,
        )
        .expect("persist SSH config");

        let restored = reconnect_saved_at(&path);

        assert_eq!(restored.url.as_deref(), Some("ws://127.0.0.1:50420/"));
        assert_eq!(
            restored.ssh_target.as_deref(),
            Some("operator@studio.example:2222")
        );
        assert_eq!(restored.remote_port, Some(19789));
        fs::remove_dir_all(path.parent().unwrap()).expect("cleanup");
    }

    fn shell(unix: &str, windows: &str) -> Command {
        let (program, flag, script) = if cfg!(windows) {
            ("cmd.exe", "/C", windows)
        } else {
            ("/bin/sh", "-c", unix)
        };
        let mut command = Command::new(program);
        command.args([flag, script]).stderr(Stdio::piped());
        command
    }

    #[test]
    fn tunnel_keeps_running_after_more_diagnostics_than_a_pipe_holds() {
        let child = shell(
            "head -c 1000000 /dev/zero >&2 && exit 7",
            "(for /L %i in (1,1,20000) do @echo diagnostics 1>&2) & exit 7",
        )
        .spawn()
        .unwrap();
        let mut tunnel = SshTunnel::new(child);
        tunnel.discard_diagnostics(thread::Builder::new()).unwrap();
        let deadline = Instant::now() + Duration::from_secs(30);
        let exit = loop {
            let exit = tunnel.child.try_wait().unwrap();
            if exit.is_some() || Instant::now() >= deadline {
                break exit;
            }
            thread::sleep(Duration::from_millis(10));
        };
        assert_eq!(
            exit.and_then(|exit| exit.code()),
            Some(7),
            "tunnel blocked on unread diagnostics"
        );
    }

    #[test]
    fn reader_startup_failure_is_returned_with_a_retry_hint() {
        let child = shell("exec sleep 30", "ping -n 30 127.0.0.1 >nul")
            .spawn()
            .unwrap();
        let mut tunnel = SshTunnel::new(child);
        let error = tunnel
            .discard_diagnostics(thread::Builder::new().stack_size(1 << 60))
            .unwrap_err();
        assert!(error.starts_with("Could not monitor the SSH tunnel: "));
        assert!(error.ends_with(". Try connecting again."));
    }

    #[cfg(unix)]
    #[test]
    fn retired_tunnel_stops_reading_while_a_helper_keeps_stderr_open() {
        let helper = "trap '' PIPE; i=0; while [ $i -lt 500 ]; do \
            echo x >&2 || { echo closed; exit; }; i=$((i+1)); sleep 0.02; done; echo open";
        let mut child = Command::new("/bin/sh")
            .args(["-c", &format!("({helper}) & exec sleep 30")])
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        let mut report = child.stdout.take().unwrap();
        let mut tunnel = SshTunnel::new(child);
        tunnel.discard_diagnostics(thread::Builder::new()).unwrap();
        thread::sleep(Duration::from_millis(200));
        drop(tunnel);
        let mut outcome = String::new();
        report.read_to_string(&mut outcome).unwrap();
        assert_eq!(outcome.trim(), "closed");
    }

    #[cfg(windows)]
    #[test]
    fn retired_tunnel_joins_its_reader_while_a_helper_keeps_stderr_open() {
        let mut child = shell("", "ping -n 11 127.0.0.1")
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let mut helper_output = child.stdout.take().unwrap();
        let mut tunnel = SshTunnel::new(child);
        tunnel.discard_diagnostics(thread::Builder::new()).unwrap();
        thread::sleep(Duration::from_secs(1));
        let retired = Instant::now();
        drop(tunnel);
        assert!(retired.elapsed() < Duration::from_secs(3));
        std::io::copy(&mut helper_output, &mut std::io::sink()).unwrap();
        assert!(
            retired.elapsed() > Duration::from_secs(5),
            "helper exited before the tunnel retired"
        );
    }
}
