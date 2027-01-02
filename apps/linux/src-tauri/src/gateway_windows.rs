//! Window selection is independent of the Primary Gateway's process and RPC owners.
use crate::gateway_profiles::{GatewayProfiles, SavedGateway};
use crate::gateway_ws::GatewayOwnership;
use crate::native_browser_platform::NavigationEvent;
use crate::remote_gateway::{self, RemoteGatewayRequest, SshTunnel};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashSet};
#[cfg(any(target_os = "windows", target_os = "linux", test))]
use std::path::PathBuf;
use std::sync::{Arc, Condvar, Mutex};
#[cfg(any(target_os = "windows", test))]
use std::{
    path::Path,
    time::{Duration, Instant},
};
use tauri::ipc::CapabilityBuilder;
use tauri::menu::{MenuItem, PredefinedMenuItem, Submenu};
use tauri::webview::{NewWindowResponse, PageLoadEvent, WebviewBuilder};
use tauri::{AppHandle, LogicalPosition, Manager, Url, Webview, WebviewUrl, WindowBuilder};

pub(crate) const PRIMARY: &str = "primary";
const SETTINGS: &str = "gateway-settings";
const INITIAL_SELECTION: &str = "initial-selection";
const LOAD_FAILURE: &str =
    "Could not load this Gateway. Check its address and connection, then try again.";
const STALE: &str = "This Gateway action was cancelled because the window or connection changed.";
pub(crate) const EDITOR_CHANGED: &str =
    "This page changed. Reopen Connection Settings and try again.";

#[derive(Clone)]
struct Route {
    url: Url,
    auth_script: Option<String>,
}

impl Route {
    fn retained_destination(&self, previous_base: &Url, current: &Url) -> Option<Url> {
        (self.url == *previous_base && matches_route(current, &self.url)).then(|| current.clone())
    }
}

pub(crate) struct PrimarySelection {
    follows: bool,
    auth_script: Option<String>,
}

impl PrimarySelection {
    pub(crate) fn follows_primary(&self) -> bool {
        self.follows
    }

    pub(crate) fn install(
        self,
        replace: impl FnOnce(Option<String>) -> Result<(), String>,
    ) -> Result<bool, String> {
        if !self.follows {
            return Ok(false);
        }
        replace(self.auth_script)?;
        Ok(true)
    }
}

#[derive(Clone)]
struct Document {
    lifetime: String,
    nonce: Option<String>,
    url: Url,
    navigation_url: Url,
    native_auth: bool,
    phase: NavigationPhase,
    navigation: u64,
    native_navigation: Option<u64>,
    queued_url: Option<Url>,
    completion: Option<SelectionCompletion>,
    profile_revision: Option<String>,
    #[cfg(target_os = "windows")]
    _browser_data: Option<Arc<TemporaryBrowserData>>,
}

#[derive(Clone, Copy, Eq, PartialEq)]
enum NavigationPhase {
    Preparing,
    Active,
    Failed,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Default)]
enum SelectionCompletion {
    #[default]
    Automatic,
    Explicit(u64),
    RestoreEdited(u64),
}

impl SelectionCompletion {
    fn remembers(self, sequence: u64) -> bool {
        matches!(self,Self::Explicit(id)|Self::RestoreEdited(id) if id==sequence)
    }
    fn presents(self, sequence: u64) -> bool {
        matches!(self,Self::Explicit(id) if id==sequence)
    }
}

#[derive(Clone)]
struct DocumentEvent {
    label: String,
    window_lifetime: String,
    document_lifetime: String,
    navigation: u64,
}

struct WindowRoute {
    lifetime: String,
    target: String,
    primary_generation: Option<u64>,
    generation: u64,
    document: Option<Document>,
    pending: Option<PendingSelection>,
    tunnel: Option<SshTunnel>,
    notice: Option<String>,
    recovery: Option<SelectionCompletion>,
}

struct PendingSelection {
    intent: Intent,
    completion: SelectionCompletion,
    action: PendingAction,
}

#[derive(Clone, Copy, Eq, PartialEq)]
enum PendingAction {
    Switch,
    Promote,
}

impl WindowRoute {
    fn pending_target(&self) -> Option<&str> {
        self.pending
            .as_ref()
            .map(|pending| pending.intent.target.as_str())
    }
}

impl Default for WindowRoute {
    fn default() -> Self {
        Self {
            lifetime: uuid::Uuid::new_v4().to_string(),
            target: PRIMARY.into(),
            primary_generation: None,
            generation: 0,
            document: None,
            pending: None,
            tunnel: None,
            notice: None,
            recovery: None,
        }
    }
}

#[derive(Debug, Eq, PartialEq)]
enum SelectionDisposition {
    Pending,
    Reuse,
    Replace,
}

#[derive(Debug, Eq, PartialEq)]
#[cfg(any(target_os = "linux", test))]
enum MainPresentation {
    Preserve,
    ReloadRemotePrimary,
    LegacyFallback,
}

#[derive(Clone)]
struct DocumentAuthority {
    label: String,
    lifetime: String,
    nonce: String,
}

#[derive(Clone)]
struct Intent {
    label: String,
    window_lifetime: String,
    generation: u64,
    source: Option<DocumentAuthority>,
    source_url: Option<Url>,
    navigation_url: Option<Url>,
    target: String,
}

#[derive(Clone)]
pub(crate) struct PromotionGuard {
    intent: Intent,
    profile_id: String,
    profile_revision: String,
}

impl PromotionGuard {
    fn matches(&self, routing: &Routing, profile: &SavedGateway) -> bool {
        profile.id == self.profile_id
            && profile.revision == self.profile_revision
            && routing.current(&self.intent)
    }

    pub(crate) fn current(&self, app: &AppHandle) -> bool {
        let owner = app.state::<GatewayWindows>();
        let Ok(profile) = owner.profiles.get(&self.profile_id) else {
            return false;
        };
        let current = owner
            .routing
            .lock()
            .is_ok_and(|routing| self.matches(&routing, &profile));
        current && source_current(app, &owner, &self.intent)
    }
}

#[derive(Default)]
enum InitialSelection {
    #[default]
    AwaitingBootstrap,
    Waiting,
    Restoring {
        generation: u64,
        window_lifetime: String,
    },
    Finished,
}

impl InitialSelection {
    fn matches(&self, intent: &Intent) -> bool {
        matches!(self,Self::Restoring {generation,window_lifetime} if *generation==intent.generation && *window_lifetime==intent.window_lifetime)
    }
}

#[derive(Default)]
struct Routing {
    primary: Option<Route>,
    primary_ownership: Option<GatewayOwnership>,
    primary_generation: u64,
    #[cfg(target_os = "linux")]
    remote_main_owner: Option<crate::gateway_ws::GatewayGeneration>,
    windows: BTreeMap<String, WindowRoute>,
    discovered: BTreeMap<String, (String, Url)>,
    granted: HashSet<(String, String)>,
    closing: bool,
    preparing: usize,
    initial_selection: InitialSelection,
    selection_sequence: u64,
    selection_target: Option<String>,
}

impl Routing {
    fn capture_remote_destinations(
        &mut self,
        mut current_url: impl FnMut(&str) -> Option<Url>,
    ) -> Result<(), String> {
        if self.primary_ownership != Some(GatewayOwnership::Remote) {
            return Err(STALE.into());
        }
        // The ready handshake follows the first committed page. Before then,
        // keep the requested destination already recorded by navigation.
        for (label, route) in &mut self.windows {
            if let Some(document) = route.document.as_mut().filter(|document| {
                document.phase == NavigationPhase::Active && document.nonce.is_some()
            }) {
                if let Some(url) = current_url(label) {
                    document.navigation_url = url;
                }
            }
        }
        Ok(())
    }

    fn select_primary(
        &mut self,
        url: &Url,
        auth_script: Option<String>,
        accepted: Option<String>,
        ownership: GatewayOwnership,
    ) -> (PrimarySelection, Vec<Intent>) {
        // The initial main replacement must consume the same accepted script
        // published to routing; a later identical Up callback will not reload it.
        let auth_script = accepted.or(auth_script);
        let (follows, reconnects) =
            self.publish_primary(url, auth_script.clone(), ownership, false);
        (
            PrimarySelection {
                follows,
                auth_script,
            },
            reconnects,
        )
    }

    fn publish_primary(
        &mut self,
        url: &Url,
        auth_script: Option<String>,
        ownership: GatewayOwnership,
        refresh_main: bool,
    ) -> (bool, Vec<Intent>) {
        let changed = self
            .primary
            .as_ref()
            .is_none_or(|previous| previous.url != *url || previous.auth_script != auth_script);
        if changed {
            self.primary_generation = self.primary_generation.wrapping_add(1);
        }
        self.primary = Some(Route {
            url: url.clone(),
            auth_script,
        });
        self.primary_ownership = Some(ownership);
        let mut labels = if changed {
            self.primary_refresh_targets()
        } else {
            Vec::new()
        };
        // Normal primary selection replaces main in DesktopState. A later hello
        // is a credential transition, so this routing owner replaces main too.
        if changed
            && refresh_main
            && !labels.iter().any(|label| label == "main")
            && self.windows.get("main").is_some_and(|route| {
                route.target == PRIMARY
                    && route.pending.is_none()
                    && route.recovery.is_none()
                    && route
                        .document
                        .as_ref()
                        .is_some_and(|doc| matches_route(&doc.navigation_url, &doc.url))
            })
        {
            labels.push("main".into());
        }
        let reconnects = labels
            .into_iter()
            .map(|label| self.refresh_primary(&label).intent.clone())
            .collect();
        (self.follows_primary(), reconnects)
    }

    fn primary_route(
        &self,
        client: Option<&crate::gateway_ws::GatewayClient>,
    ) -> Result<Route, String> {
        let mut route = self
            .primary
            .clone()
            .ok_or("The Primary Gateway is not ready yet.")?;
        if self.primary_ownership == Some(GatewayOwnership::Remote) {
            let client = client.ok_or("Native Gateway connection is unavailable.")?;
            route.auth_script = Some(client.with_native_control_bootstrap(
                client.generation(),
                |dashboard, script| {
                    if dashboard != route.url {
                        return Err(STALE.into());
                    }
                    Ok(script)
                },
            )?);
        }
        Ok(route)
    }

    fn native_document(&self, label: &str, lifetime: &str, url: &Url) -> bool {
        self.windows.get(label).is_some_and(|route| {
            route.target == PRIMARY
                && route.document.as_ref().is_some_and(|doc| {
                    doc.native_auth && doc.lifetime == lifetime && matches_route(url, &doc.url)
                })
        })
    }

    fn document_navigation(&mut self, label: &str, lifetime: &str, url: &Url) -> bool {
        if self.closing {
            return false;
        }
        let Some(doc) = self
            .windows
            .get(label)
            .and_then(|route| route.document.as_ref())
            .filter(|doc| doc.lifetime == lifetime)
        else {
            return false;
        };
        if doc.phase == NavigationPhase::Preparing {
            return url.as_str() == "about:blank";
        }
        if doc.phase == NavigationPhase::Failed {
            return false;
        }
        // An installed initialization script belongs to this document's Primary
        // projection. Block a reload before it can replay retired credentials.
        if self.native_document(label, lifetime, url)
            && self.windows[label].primary_generation != Some(self.primary_generation)
        {
            return false;
        }
        self.retire_initial_document(label);
        let route = self.windows.get_mut(label).expect("current document");
        route.generation = route.generation.wrapping_add(1);
        route.pending = None;
        let doc = route.document.as_mut().expect("current document");
        doc.navigation = doc.navigation.wrapping_add(1);
        doc.navigation_url = url.clone();
        doc.phase = NavigationPhase::Active;
        doc.nonce = None;
        true
    }

    fn admit_document_navigation(
        &mut self,
        label: &str,
        lifetime: &str,
        url: &Url,
    ) -> (bool, Option<Intent>) {
        if self.document_navigation(label, lifetime, url) {
            return (true, None);
        }
        let replace = !self.closing
            && self.native_document(label, lifetime, url)
            && self.windows.get(label).is_some_and(|route| {
                route
                    .document
                    .as_ref()
                    .is_some_and(|doc| doc.phase == NavigationPhase::Active)
                    && route.primary_generation != Some(self.primary_generation)
                    && route
                        .pending
                        .as_ref()
                        .is_none_or(|pending| pending.intent.target == PRIMARY)
            });
        let replacement = replace.then(|| {
            let pending = self.refresh_primary(label);
            pending.intent.navigation_url = Some(url.clone());
            pending.intent.clone()
        });
        (false, replacement)
    }

    fn document_event(&self, label: &str, lifetime: &str) -> Option<DocumentEvent> {
        let route = self.windows.get(label)?;
        let doc = route
            .document
            .as_ref()
            .filter(|doc| doc.lifetime == lifetime)?;
        Some(DocumentEvent {
            label: label.into(),
            window_lifetime: route.lifetime.clone(),
            document_lifetime: lifetime.into(),
            navigation: doc.navigation,
        })
    }

    fn native_document_event(
        &mut self,
        label: &str,
        lifetime: &str,
        native: NavigationEvent,
    ) -> Option<DocumentEvent> {
        if self.closing {
            return None;
        }
        let doc = self.windows.get_mut(label)?.document.as_mut()?;
        if doc.lifetime != lifetime || doc.phase != NavigationPhase::Active {
            return None;
        }
        if matches!(native, NavigationEvent::Started) {
            doc.native_navigation = Some(doc.navigation);
            return None;
        }
        // Native identity filtering pairs this result with the captured start.
        // A later policy callback can precede its own native Started callback.
        let navigation = doc.native_navigation.take()?;
        let mut event = self.document_event(label, lifetime)?;
        event.navigation = navigation;
        self.current_document(&event)?;
        if matches!(native, NavigationEvent::Failed) {
            self.document_failed(label, lifetime)
        } else {
            Some(event)
        }
    }

    fn current_document(&self, event: &DocumentEvent) -> Option<(&WindowRoute, &Document)> {
        if self.closing {
            return None;
        }
        let route = self.windows.get(&event.label)?;
        let doc = route.document.as_ref()?;
        (route.lifetime == event.window_lifetime
            && doc.lifetime == event.document_lifetime
            && doc.navigation == event.navigation)
            .then_some((route, doc))
    }

    fn document_failed(&mut self, label: &str, lifetime: &str) -> Option<DocumentEvent> {
        let event = self.document_event(label, lifetime)?;
        if self.closing {
            return None;
        }
        let doc = self.windows.get_mut(label)?.document.as_mut()?;
        if doc.phase == NavigationPhase::Failed {
            return None;
        }
        doc.phase = NavigationPhase::Failed;
        doc.nonce = None;
        Some(event)
    }

    fn failed_document(&self, event: &DocumentEvent) -> bool {
        self.current_document(event).is_some_and(|(route, doc)| {
            route.pending.is_none() && doc.phase == NavigationPhase::Failed
        })
    }

    fn begin_document_recovery(&mut self, event: &DocumentEvent) -> Option<(Intent, bool)> {
        if !self.failed_document(event) {
            return None;
        }
        let route = self.windows.get_mut(&event.label)?;
        let target = route.target.clone();
        let completion = route
            .document
            .as_mut()?
            .completion
            .take()
            .unwrap_or_default();
        let present = completion.presents(self.selection_sequence);
        let pending = self.begin(&event.label, &target, None);
        pending.completion = completion;
        Some((pending.intent.clone(), present))
    }

    fn complete_document(
        &mut self,
        event: &DocumentEvent,
        url: &Url,
    ) -> Option<(Document, SelectionCompletion, Option<String>)> {
        self.current_document(event)?;
        let route = self.windows.get_mut(&event.label)?;
        let doc = route.document.as_mut()?;
        if doc.phase != NavigationPhase::Active || !matches_route(url, &doc.url) {
            return None;
        }
        doc.nonce = Some(uuid::Uuid::new_v4().to_string());
        let completion = doc.completion.take().unwrap_or_default();
        Some((doc.clone(), completion, route.notice.take()))
    }

    fn bootstrap_admitted(&mut self) {
        if matches!(self.initial_selection, InitialSelection::AwaitingBootstrap) {
            self.initial_selection = InitialSelection::Waiting;
        }
    }

    fn retire_initial_document(&mut self, label: &str) {
        if label != "main" {
            return;
        }
        let matching = match &self.initial_selection {
            InitialSelection::Restoring {
                generation,
                window_lifetime,
            } => self.windows.get(label).is_some_and(|route| {
                route.generation == *generation && route.lifetime == *window_lifetime
            }),
            _ => false,
        };
        if matching {
            self.initial_selection = InitialSelection::Waiting;
        }
    }

    fn reserve_initial_selection(&mut self, local_url: Option<Url>) -> Option<Intent> {
        if self.closing || !matches!(self.initial_selection, InitialSelection::Waiting) {
            return None;
        }
        let route = self.windows.entry("main".into()).or_default();
        if route.target != PRIMARY || route.pending.is_some() {
            return None;
        }
        let source = if local_url.is_some() {
            None
        } else {
            let document = route.document.as_ref()?;
            Some(DocumentAuthority {
                label: "main".into(),
                lifetime: document.lifetime.clone(),
                nonce: document.nonce.clone()?,
            })
        };
        let mut intent = self.begin("main", INITIAL_SELECTION, source).intent.clone();
        intent.source_url = local_url;
        self.initial_selection = InitialSelection::Restoring {
            generation: intent.generation,
            window_lifetime: intent.window_lifetime.clone(),
        };
        Some(intent)
    }

    fn resolve_initial_selection(
        &mut self,
        intent: &Intent,
        target: Option<&str>,
    ) -> Option<Intent> {
        if !self.initial_selection.matches(intent) || !self.current(intent) {
            return None;
        }
        if let Some(target) = target {
            let mut next = self
                .begin("main", target, intent.source.clone())
                .intent
                .clone();
            next.source_url = intent.source_url.clone();
            self.initial_selection = InitialSelection::Restoring {
                generation: next.generation,
                window_lifetime: next.window_lifetime.clone(),
            };
            Some(next)
        } else {
            self.cancel("main");
            self.initial_selection = InitialSelection::Finished;
            None
        }
    }

    fn finish_initial_selection(&mut self, intent: &Intent) {
        if self.initial_selection.matches(intent) {
            if self.current(intent) {
                self.cancel("main");
            }
            self.initial_selection = InitialSelection::Finished;
        }
    }

    fn explicit_selection(&mut self) {
        if let InitialSelection::Restoring {
            generation,
            window_lifetime,
        } = &self.initial_selection
        {
            if self.windows.get("main").is_some_and(|route| {
                route.generation == *generation && route.lifetime == *window_lifetime
            }) {
                self.cancel("main");
            }
        }
        self.initial_selection = InitialSelection::Finished;
    }

    fn settings_page_load(&mut self, started: bool) {
        self.explicit_selection();
        if started {
            self.cancel("main");
        }
    }

    fn primary_kind(&self) -> &'static str {
        if self.primary_ownership == Some(GatewayOwnership::Remote) {
            "remote"
        } else {
            "local"
        }
    }

    #[cfg(any(target_os = "linux", test))]
    fn main_presentation(&self) -> MainPresentation {
        if self.closing
            || self.windows.get("main").is_some_and(|route| {
                route.target != PRIMARY || route.recovery.is_some() || route.pending.is_some()
            })
        {
            MainPresentation::Preserve
        } else if self.primary_ownership == Some(GatewayOwnership::Remote)
            && self.can_reuse("main", PRIMARY)
        {
            MainPresentation::ReloadRemotePrimary
        } else {
            MainPresentation::LegacyFallback
        }
    }

    #[cfg(target_os = "linux")]
    fn can_restore_remote_main(&self, owner: crate::gateway_ws::GatewayGeneration) -> bool {
        !self.closing
            && self.remote_main_owner == Some(owner)
            && self.primary_ownership == Some(GatewayOwnership::Remote)
            && self.primary.is_some()
            && !self.windows.contains_key("main")
    }

    fn follows_primary(&self) -> bool {
        self.windows.get("main").is_none_or(|route| {
            route.recovery.is_none() && route.target == PRIMARY && route.pending.is_none()
        })
    }

    fn begin(
        &mut self,
        label: &str,
        target: &str,
        source: Option<DocumentAuthority>,
    ) -> &mut PendingSelection {
        let route = self.windows.entry(label.to_string()).or_default();
        route.generation = route.generation.wrapping_add(1);
        let intent = Intent {
            label: label.to_string(),
            window_lifetime: route.lifetime.clone(),
            generation: route.generation,
            source,
            source_url: None,
            navigation_url: None,
            target: target.to_string(),
        };
        let completion = if route.target == target {
            route.recovery.unwrap_or_default()
        } else {
            SelectionCompletion::Automatic
        };
        let pending = route.pending.insert(PendingSelection {
            intent,
            completion,
            action: PendingAction::Switch,
        });
        if let Some(doc) = &mut route.document {
            doc.completion = None;
        }
        pending
    }

    fn begin_promotion(&mut self, label: &str, target: &str, source: DocumentAuthority) -> Intent {
        let pending = self.begin(label, target, Some(source));
        pending.action = PendingAction::Promote;
        pending.intent.clone()
    }

    fn refresh_primary(&mut self, label: &str) -> &mut PendingSelection {
        let route = self.windows.get(label);
        let inherited = route.and_then(|route| route.pending.as_ref());
        let document = route.and_then(|route| route.document.as_ref());
        let source_url = inherited.map_or_else(
            || {
                document
                    .filter(|doc| doc.navigation_url.as_str() != "about:blank")
                    .map(|doc| doc.navigation_url.clone())
            },
            |pending| pending.intent.source_url.clone(),
        );
        let destination = inherited
            .and_then(|pending| pending.intent.navigation_url.as_ref())
            .or_else(|| document.map(|doc| &doc.navigation_url));
        let previous_base = route
            .filter(|route| route.target == PRIMARY)
            .and(document)
            .map(|doc| &doc.url);
        let navigation_url = previous_base
            .zip(destination)
            .and_then(|(base, destination)| {
                self.primary
                    .as_ref()
                    .and_then(|primary| primary.retained_destination(base, destination))
            });
        let completion = inherited
            .map(|pending| pending.completion)
            .or_else(|| document.and_then(|doc| doc.completion));
        let source = inherited.and_then(|pending| pending.intent.source.clone());
        let pending = self.begin(label, PRIMARY, source);
        pending.intent.source_url = source_url;
        pending.intent.navigation_url = navigation_url;
        if let Some(completion) = completion {
            pending.completion = completion;
        }
        pending
    }

    fn primary_refresh_targets(&self) -> Vec<String> {
        self.windows
            .iter()
            .filter(|(label, route)| match &route.pending {
                Some(pending) => {
                    pending.action == PendingAction::Switch
                        && pending.intent.target == PRIMARY
                        && self.current(&pending.intent)
                }
                None => {
                    label.as_str() != "main"
                        && route.target == PRIMARY
                        && route.primary_generation.is_some()
                        && route.recovery.is_none()
                }
            })
            .map(|(label, _)| label.clone())
            .collect()
    }

    fn current(&self, intent: &Intent) -> bool {
        !self.closing
            && self.owns_intent(intent)
            && intent
                .source
                .as_ref()
                .is_none_or(|source| self.source_current(source))
    }

    fn owns_intent(&self, intent: &Intent) -> bool {
        self.windows.get(&intent.label).is_some_and(|route| {
            route.lifetime == intent.window_lifetime
                && route.generation == intent.generation
                && route.pending_target() == Some(&intent.target)
        })
    }

    fn cancel_intent(&mut self, intent: &Intent) {
        if self.owns_intent(intent) {
            self.cancel(&intent.label);
        }
    }

    fn primary_window(&self) -> Option<(String, bool)> {
        self.window_for_target(PRIMARY).map(|label| {
            let replace = !self.can_reuse(&label, PRIMARY);
            (label, replace)
        })
    }

    fn window_for_target(&self, target: &str) -> Option<String> {
        self.windows
            .iter()
            .find(|(_, route)| {
                route.target == target
                    && !(target == PRIMARY
                        && route.primary_generation.is_none()
                        && route
                            .pending_target()
                            .is_some_and(|pending| pending != PRIMARY))
            })
            .or_else(|| {
                self.windows
                    .iter()
                    .find(|(_, route)| route.pending_target() == Some(target))
            })
            .map(|(label, _)| label.clone())
    }

    fn can_reuse(&self, label: &str, target: &str) -> bool {
        self.windows.get(label).is_some_and(|route| {
            route.target == target
                && route.recovery.is_none()
                && route
                    .document
                    .as_ref()
                    .is_some_and(|doc| doc.nonce.is_some())
                && (target != PRIMARY || route.primary_generation == Some(self.primary_generation))
        })
    }

    fn admit_selection(
        &mut self,
        label: &str,
        target: &str,
        force: bool,
        explicit: bool,
    ) -> SelectionDisposition {
        let joining = self
            .windows
            .get(label)
            .and_then(|route| route.pending.as_ref())
            .filter(|pending| {
                pending.intent.target == target
                    && pending.action == PendingAction::Switch
                    && self.current(&pending.intent)
            })
            .map(|pending| pending.intent.clone());
        if let Some(intent) = joining {
            self.upgrade_selection(&intent, explicit);
            return SelectionDisposition::Pending;
        }
        let loading = self
            .windows
            .get_mut(label)
            .filter(|route| route.target == target)
            .and_then(|route| route.document.as_mut())
            .filter(|doc| {
                doc.completion.is_some()
                    && doc.nonce.is_none()
                    && doc.phase != NavigationPhase::Failed
            });
        if let Some(doc) = loading {
            if explicit {
                self.selection_sequence = self.selection_sequence.wrapping_add(1);
                self.selection_target = Some(target.to_string());
                doc.completion = Some(SelectionCompletion::Explicit(self.selection_sequence));
            }
            return SelectionDisposition::Pending;
        }
        let reuse = !force && self.can_reuse(label, target);
        self.cancel(label);
        if reuse {
            SelectionDisposition::Reuse
        } else {
            SelectionDisposition::Replace
        }
    }

    fn upgrade_selection(&mut self, intent: &Intent, explicit: bool) {
        if !self.current(intent) {
            return;
        }
        if explicit {
            self.selection_sequence = self.selection_sequence.wrapping_add(1);
            self.selection_target = Some(intent.target.clone());
        }
        if let Some(pending) = self
            .windows
            .get_mut(&intent.label)
            .and_then(|route| route.pending.as_mut())
        {
            pending.intent = intent.clone();
            if explicit {
                pending.completion = SelectionCompletion::Explicit(self.selection_sequence);
            }
        }
    }

    fn begin_profile_edit(&mut self, label: &str, target: &str, remember: bool) -> Intent {
        let completion = (remember && !self.closing)
            .then_some(SelectionCompletion::RestoreEdited(self.selection_sequence));
        let pending = self.begin(label, target, None);
        if let Some(completion) = completion {
            pending.completion = completion;
        }
        pending.intent.clone()
    }

    fn remembers_edited_target(&self, id: &str) -> bool {
        self.windows.values().any(|route| {
            (route.target == id
                && [
                    route.recovery,
                    route.document.as_ref().and_then(|doc| doc.completion),
                ]
                .into_iter()
                .flatten()
                .any(|completion| completion.remembers(self.selection_sequence)))
                || route.pending.as_ref().is_some_and(|pending| {
                    pending.intent.target == id
                        && self
                            .selection_completion(&pending.intent)
                            .remembers(self.selection_sequence)
                })
        })
    }

    fn selection_completion(&self, intent: &Intent) -> SelectionCompletion {
        if !self.current(intent) {
            return SelectionCompletion::Automatic;
        }
        self.windows
            .get(&intent.label)
            .and_then(|route| route.pending.as_ref())
            .map(|pending| pending.completion)
            .unwrap_or_default()
    }

    fn needs_primary_refresh(&self, label: &str) -> bool {
        !self.closing
            && self.primary.is_some()
            && self.windows.get(label).is_some_and(|route| {
                route.target == PRIMARY
                    && route.recovery.is_none()
                    && route.pending.is_none()
                    && route.primary_generation != Some(self.primary_generation)
            })
    }

    fn enter_profile_recovery(
        &mut self,
        intent: &Intent,
        saved_target: Option<&str>,
    ) -> Result<Option<SshTunnel>, String> {
        if !self.current(intent) || saved_target.is_some_and(|id| id != intent.target) {
            return Err(STALE.into());
        }
        let route = self.windows.get_mut(&intent.label).ok_or(STALE)?;
        route.target = saved_target.unwrap_or(PRIMARY).to_string();
        route.generation = route.generation.wrapping_add(1);
        route.document = None;
        route.recovery = Some(
            match route
                .pending
                .as_ref()
                .map(|pending| pending.completion)
                .unwrap_or_default()
            {
                SelectionCompletion::Explicit(sequence)
                | SelectionCompletion::RestoreEdited(sequence) => {
                    SelectionCompletion::RestoreEdited(sequence)
                }
                SelectionCompletion::Automatic => SelectionCompletion::Automatic,
            },
        );
        route.pending = None;
        Ok(route.tunnel.take())
    }

    fn suspend_document(&mut self, label: &str) {
        if label == "main" {
            self.explicit_selection();
        }
        self.cancel(label);
        if let Some(route) = self.windows.get_mut(label) {
            route.document = None;
            route.recovery = None;
            route.notice = None;
        }
    }

    fn reserve_saved_restore(&mut self, source_url: Url) -> Option<Intent> {
        let target = self.windows.get("main")?.target.clone();
        if self.closing || target == PRIMARY {
            return None;
        }
        let pending = self.begin("main", &target, None);
        pending.intent.source_url = Some(source_url);
        Some(pending.intent.clone())
    }

    fn returning_from_editor(&self, url: &Url) -> bool {
        self.windows
            .get("main")
            .and_then(|route| route.pending.as_ref())
            .is_some_and(|pending| {
                pending.intent.source_url.as_ref() == Some(url) && self.current(&pending.intent)
            })
    }

    fn source_current(&self, source: &DocumentAuthority) -> bool {
        self.windows
            .get(&source.label)
            .and_then(|route| route.document.as_ref())
            .is_some_and(|doc| {
                doc.lifetime == source.lifetime && doc.nonce.as_ref() == Some(&source.nonce)
            })
    }

    fn cancel(&mut self, label: &str) {
        if let Some(route) = self.windows.get_mut(label) {
            route.generation = route.generation.wrapping_add(1);
            route.pending = None;
            if let Some(doc) = &mut route.document {
                doc.completion = None;
            }
        }
    }

    fn invalidate_profile(&mut self, id: &str) -> Vec<String> {
        let mut affected = Vec::new();
        for (label, route) in &mut self.windows {
            if route.pending_target() == Some(id) || route.target == id {
                route.generation = route.generation.wrapping_add(1);
                route.pending = None;
            }
            if route.target == id {
                if let Some(doc) = &mut route.document {
                    doc.nonce = None;
                    doc.lifetime = uuid::Uuid::new_v4().to_string();
                }
                affected.push(label.clone());
            }
        }
        affected
    }
}

pub(crate) struct GatewayWindows {
    profiles: Arc<GatewayProfiles>,
    routing: Mutex<Routing>,
    menus: Mutex<Vec<Submenu<tauri::Wry>>>,
    idle: Condvar,
    #[cfg(target_os = "windows")]
    browser_cleanup: Arc<BrowserDataCleanup>,
}

#[derive(Clone)]
pub(crate) struct DocumentRegistration {
    app: AppHandle,
    label: String,
    pub script: String,
    pub lifetime: String,
    #[cfg(target_os = "windows")]
    browser_data: Option<Arc<TemporaryBrowserData>>,
    #[cfg(target_os = "linux")]
    profile_data: Option<PathBuf>,
}

type DocumentReady = Arc<dyn Fn(&Webview) + Send + Sync>;

impl DocumentRegistration {
    pub fn initial_url(&self) -> WebviewUrl {
        WebviewUrl::External(Url::parse("about:blank").expect("blank URL"))
    }

    pub fn configure(&self, builder: WebviewBuilder<tauri::Wry>) -> WebviewBuilder<tauri::Wry> {
        let registration = self.clone();
        let builder = builder.on_navigation(move |url| {
            let app = &registration.app;
            let owner = app.state::<GatewayWindows>();
            let native = owner.routing.lock().is_ok_and(|state| {
                state.native_document(&registration.label, &registration.lifetime, url)
            });
            if native {
                let Some(client) = app.try_state::<crate::gateway_ws::GatewayClient>() else {
                    return false;
                };
                // Revalidate here even before a queued connection-state callback:
                // a reload must not execute the old installed startup script.
                if owner
                    .refresh_primary_native_auth(app, &client, client.generation())
                    .is_err()
                {
                    return false;
                }
            }
            let (allowed, replacement) = owner
                .routing
                .lock()
                .map(|mut state| {
                    state.admit_document_navigation(
                        &registration.label,
                        &registration.lifetime,
                        url,
                    )
                })
                .unwrap_or((false, None));
            if let Some(intent) = replacement {
                schedule_selection(app, intent);
            }
            allowed
        });
        #[cfg(target_os = "windows")]
        if let Some(data) = &self.browser_data {
            return builder.data_directory(data.path.clone());
        }
        // A saved Gateway keeps its dashboard storage, and with it the Control
        // UI's paired device identity, across switches and restarts. Native
        // macOS keeps one persistent website data store per saved profile.
        #[cfg(target_os = "linux")]
        if let Some(path) = &self.profile_data {
            return builder.incognito(false).data_directory(path.clone());
        }
        builder
    }

    pub fn page_load(&self, view: Webview, url: &Url, started: bool) {
        // Capture the whole registration in the native callback: its Windows
        // directory lease must outlive the actual WebView, including close.
        let app = view.app_handle().clone();
        app.state::<GatewayWindows>()
            .page_load(view, &self.lifetime, url, started);
    }

    pub fn start(&self, view: Webview, ready: impl Fn(&Webview) + Send + Sync + 'static) {
        let registration = self.clone();
        let ready: DocumentReady = Arc::new(ready);
        tauri::async_runtime::spawn(async move {
            let app = registration.app.clone();
            let label = registration.label.clone();
            let lifetime = registration.lifetime.clone();
            #[cfg(target_os = "linux")]
            let microphone = {
                let app = app.clone();
                let label = label.clone();
                let lifetime = lifetime.clone();
                let profiles = app.state::<GatewayWindows>().profiles.clone();
                let notify = app.clone();
                crate::native_browser_platform::install_dashboard_microphone(
                    &view,
                    move |url| {
                        app.state::<GatewayWindows>()
                            .microphone_consent(&app, &label, &lifetime, url)
                    },
                    move |key| {
                        profiles.set_microphone_access(key, true)?;
                        notify.state::<GatewayWindows>().publish(&notify);
                        Ok(())
                    },
                )
                .await
            };
            let observer_app = app.clone();
            let observer_label = label.clone();
            let observer_lifetime = lifetime.clone();
            let observed =
                crate::native_browser_platform::observe_navigation_events(&view, move |native| {
                    let event = observer_app
                        .state::<GatewayWindows>()
                        .routing
                        .lock()
                        .ok()
                        .and_then(|mut state| {
                            state.native_document_event(&observer_label, &observer_lifetime, native)
                        });
                    let Some(event) = event else {
                        return;
                    };
                    match native {
                        NavigationEvent::Succeeded => {
                            schedule_document_success(&observer_app, event, Arc::clone(&ready))
                        }
                        NavigationEvent::Failed => schedule_document_failure(&observer_app, event),
                        NavigationEvent::Started => {}
                    }
                })
                .await;
            let _ = on_main(&app, move |app| {
                let owner = app.state::<GatewayWindows>();
                let target = {
                    let mut state = owner.routing.lock().map_err(|_| STALE)?;
                    let Some(doc) = state
                        .windows
                        .get_mut(&label)
                        .and_then(|route| route.document.as_mut())
                        .filter(|doc| {
                            doc.lifetime == lifetime && doc.phase == NavigationPhase::Preparing
                        })
                    else {
                        return Ok(());
                    };
                    #[cfg(target_os = "linux")]
                    let observed = observed.and(microphone);
                    if observed.is_err() {
                        None
                    } else {
                        doc.phase = NavigationPhase::Active;
                        doc.queued_url.take()
                    }
                };
                if let Some(target) = target {
                    if view.navigate(target).is_ok() {
                        return Ok(());
                    }
                }
                let event = owner
                    .routing
                    .lock()
                    .map_err(|_| STALE)?
                    .document_failed(&label, &lifetime);
                if let Some(event) = event {
                    schedule_document_failure(app, event);
                }
                Ok(())
            })
            .await;
        });
    }
}

#[cfg(any(target_os = "windows", test))]
#[derive(Default)]
struct BrowserDataCleanup {
    pending: Mutex<usize>,
    idle: Condvar,
}

#[cfg(any(target_os = "windows", test))]
impl BrowserDataCleanup {
    fn wait(&self) {
        let deadline = Instant::now() + Duration::from_secs(10);
        let mut pending = self.pending.lock().expect("browser data cleanup");
        while *pending > 0 {
            let Some(remaining) = deadline.checked_duration_since(Instant::now()) else {
                break;
            };
            let (next, timed) = self
                .idle
                .wait_timeout(pending, remaining)
                .expect("browser data cleanup");
            pending = next;
            if timed.timed_out() {
                break;
            }
        }
    }
}

#[cfg(any(target_os = "windows", test))]
struct TemporaryBrowserData {
    path: PathBuf,
    cleanup: Arc<BrowserDataCleanup>,
}

#[cfg(any(target_os = "windows", test))]
impl TemporaryBrowserData {
    fn create(parent: &Path, cleanup: Arc<BrowserDataCleanup>) -> Result<Arc<Self>, String> {
        std::fs::create_dir_all(parent)
            .map_err(|_| "Could not create private Gateway browser storage.")?;
        let path = parent.join(uuid::Uuid::new_v4().to_string());
        // create_dir establishes ownership; an existing directory is never adopted.
        std::fs::create_dir(&path)
            .map_err(|_| "Could not create private Gateway browser storage.")?;
        *cleanup.pending.lock().expect("browser data cleanup") += 1;
        Ok(Arc::new(Self { path, cleanup }))
    }
}

#[cfg(any(target_os = "windows", test))]
impl Drop for TemporaryBrowserData {
    fn drop(&mut self) {
        let path = self.path.clone();
        let cleanup = Arc::clone(&self.cleanup);
        tauri::async_runtime::spawn_blocking(move || {
            // WebView2 may release its browser-process handles after controller
            // destruction. Retry only this known, task-owned native directory.
            let deadline = Instant::now() + Duration::from_secs(5);
            loop {
                match std::fs::remove_dir_all(&path) {
                    Ok(()) => break,
                    Err(error) if error.kind() == std::io::ErrorKind::NotFound => break,
                    Err(_) if Instant::now() < deadline => {
                        std::thread::sleep(Duration::from_millis(250))
                    }
                    Err(_) => {
                        eprintln!("Temporary Gateway browser storage could not be removed.");
                        break;
                    }
                }
            }
            *cleanup.pending.lock().expect("browser data cleanup") -= 1;
            cleanup.idle.notify_all();
        });
    }
}

#[cfg(target_os = "linux")]
pub(crate) fn profile_browser_root(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_local_data_dir()
        .map(|dir| dir.join("gateway-profiles"))
        .map_err(|_| "Could not locate saved Gateway browser storage.".to_string())
}

#[cfg(target_os = "linux")]
fn private_profile_dir(path: PathBuf) -> Result<PathBuf, String> {
    use std::os::unix::fs::DirBuilderExt;
    std::fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(&path)
        .map_err(|_| "Could not create saved Gateway browser storage.")?;
    Ok(path)
}

#[cfg(any(target_os = "windows", test))]
fn isolated_browser_document(label: &str, target: &str) -> bool {
    label != "main" || target != PRIMARY
}

pub(crate) fn matches_route(candidate: &Url, expected: &Url) -> bool {
    if !crate::external_browser_url_allowed(candidate) || candidate.origin() != expected.origin() {
        return false;
    }
    let base = expected.path().trim_end_matches('/');
    base.is_empty()
        || candidate.path() == base
        || candidate
            .path()
            .strip_prefix(base)
            .is_some_and(|suffix| suffix.starts_with('/'))
}

fn scoped_script(document: &Document, body: &str) -> String {
    let origin = json!(document.url.origin().ascii_serialization());
    let base = json!(document.url.path().trim_end_matches('/'));
    format!("(() => {{ if (window !== window.top || location.origin !== {origin}) return; const base={base}; if (base && location.pathname !== base && !location.pathname.startsWith(base+'/')) return; {body} }})();")
}

impl GatewayWindows {
    #[cfg(target_os = "linux")]
    fn forget_microphone(&self, app: &AppHandle, key: &str) -> Result<(), String> {
        self.profiles.set_microphone_access(key, false)?;
        self.publish(app);
        Ok(())
    }

    #[cfg(target_os = "linux")]
    fn microphone_consent(
        &self,
        app: &AppHandle,
        label: &str,
        lifetime: &str,
        url: &Url,
    ) -> Option<crate::microphone_linux::Consent> {
        use crate::microphone_linux::Consent;
        let (gateway, key) = self.microphone_target(app, label, lifetime, url)?;
        let Some(key) = key else {
            return Some(Consent::Ask { gateway, key: None });
        };
        Some(match self.profiles.microphone_access() {
            Ok(keys) if keys.contains(&key) => Consent::Allow,
            Ok(_) => Consent::Ask {
                gateway,
                key: Some(key),
            },
            Err(_) => Consent::Ask { gateway, key: None },
        })
    }

    #[cfg(target_os = "linux")]
    fn microphone_target(
        &self,
        app: &AppHandle,
        label: &str,
        lifetime: &str,
        url: &Url,
    ) -> Option<(String, Option<String>)> {
        let state = self.routing.lock().ok()?;
        let route = state.windows.get(label)?;
        let doc = route.document.as_ref()?;
        if state.closing
            || doc.lifetime != lifetime
            || doc.phase != NavigationPhase::Active
            || !matches_route(url, &doc.url)
        {
            return None;
        }
        let mut gateway = format!(
            "{}{}",
            doc.url.origin().ascii_serialization(),
            doc.url.path().trim_end_matches('/')
        );
        let key = if route.target == PRIMARY {
            if route.primary_generation != Some(state.primary_generation) {
                return None;
            }
            let key = match state.primary_ownership? {
                GatewayOwnership::Remote => {
                    let scope = app
                        .try_state::<crate::gateway_ws::GatewayClient>()?
                        .remote_microphone_scope(&doc.url)?;
                    if scope.starts_with("ssh://") {
                        gateway = format!("{scope} ({gateway})");
                    }
                    scope
                }
                GatewayOwnership::Local => gateway.clone(),
            };
            drop(state);
            key
        } else if let Some(revision) = &doc.profile_revision {
            let id = route.target.clone();
            let revision = revision.clone();
            drop(state);
            let profile = self.profiles.get(&id).ok()?;
            if profile.revision != revision {
                return None;
            }
            gateway = format!("{} ({gateway})", profile.name);
            id
        } else {
            return Some((gateway, None));
        };
        Some((gateway, Some(key)))
    }

    pub(crate) fn has_saved_profiles(&self) -> Result<bool, String> {
        self.profiles.list().map(|profiles| !profiles.is_empty())
    }
    pub fn new(profiles: Arc<GatewayProfiles>) -> Self {
        Self {
            profiles,
            routing: Mutex::new(Routing::default()),
            menus: Mutex::new(Vec::new()),
            idle: Condvar::new(),
            #[cfg(target_os = "windows")]
            browser_cleanup: Arc::new(BrowserDataCleanup::default()),
        }
    }

    pub fn primary_selected(
        &self,
        app: &AppHandle,
        url: &Url,
        auth_script: Option<String>,
        ownership: GatewayOwnership,
    ) -> Result<PrimarySelection, String> {
        let (selection, reconnects) = {
            let mut state = self.routing.lock().map_err(|_| STALE)?;
            // A fast native hello may precede this route's publication. Sample
            // its accepted binding here as well as in the later Up callback.
            let accepted = if ownership == GatewayOwnership::Remote {
                app.try_state::<crate::gateway_ws::GatewayClient>()
                    .and_then(|client| {
                        client
                            .with_native_control_bootstrap(
                                client.generation(),
                                |dashboard, script| {
                                    if dashboard != *url {
                                        return Err(STALE.into());
                                    }
                                    Ok(script)
                                },
                            )
                            .ok()
                    })
            } else {
                None
            };
            state.select_primary(url, auth_script, accepted, ownership)
        };
        for intent in reconnects {
            schedule_selection(app, intent);
        }
        self.publish(app);
        Ok(selection)
    }

    pub(crate) fn refresh_primary_native_auth(
        &self,
        app: &AppHandle,
        client: &crate::gateway_ws::GatewayClient,
        generation: crate::gateway_ws::GatewayGeneration,
    ) -> Result<(), String> {
        let reconnects = {
            // Same routing -> native config/session lock order as connectAuth.
            let mut state = self.routing.lock().map_err(|_| STALE)?;
            // History API transitions do not necessarily trigger a navigation
            // callback. Capture the live destination before fencing replacement.
            state.capture_remote_destinations(|label| {
                app.get_webview(label).and_then(|view| view.url().ok())
            })?;
            client.with_native_control_bootstrap(generation, |dashboard, script| {
                if state
                    .primary
                    .as_ref()
                    .is_none_or(|route| route.url != dashboard)
                {
                    return Err(STALE.into());
                }
                Ok(state
                    .publish_primary(&dashboard, Some(script), GatewayOwnership::Remote, true)
                    .1)
            })?
        };
        for intent in reconnects {
            schedule_selection(app, intent);
        }
        self.publish(app);
        Ok(())
    }

    pub fn main_is_primary(&self) -> bool {
        self.routing
            .lock()
            .is_ok_and(|state| state.follows_primary())
    }

    pub fn main_has_selected_gateway(&self) -> bool {
        self.routing.lock().is_ok_and(|state| {
            state
                .windows
                .get("main")
                .is_some_and(|route| route.target != PRIMARY)
        })
    }

    pub(crate) fn check_editor(&self, url: &Url) -> Result<(), String> {
        let routing = self.routing.lock().map_err(|_| STALE)?;
        if routing.closing {
            return Err(STALE.into());
        }
        if routing.returning_from_editor(url) {
            return Err(
                "Returning to the dashboard. Reopen Connection Settings to edit it.".into(),
            );
        }
        Ok(())
    }

    #[cfg(target_os = "linux")]
    pub(crate) fn restore_remote_main(
        &self,
        app: &AppHandle,
        client: &crate::gateway_ws::GatewayClient,
        fallback: &Url,
    ) -> Result<bool, String> {
        let route = {
            let state = self.routing.lock().map_err(|_| STALE)?;
            if !state.can_restore_remote_main(client.generation()) {
                return Ok(false);
            }
            state.primary_route(Some(client))?
        };
        if let Err(error) = replace_document(app, "main", PRIMARY, route) {
            crate::restore_recovery_page(app, fallback).map_err(|recovery| {
                format!("{error} Could not restore the recovery page: {recovery}")
            })?;
            return Err(error);
        }
        Ok(true)
    }

    #[cfg(target_os = "linux")]
    pub fn present_main_dashboard(&self, app: &AppHandle) -> Result<bool, String> {
        let presentation = self.routing.lock().map_err(|_| STALE)?.main_presentation();
        match presentation {
            MainPresentation::Preserve => Ok(true),
            MainPresentation::LegacyFallback => Ok(false),
            MainPresentation::ReloadRemotePrimary => {
                if !self.ready_document(app, "main") {
                    return Ok(false);
                }
                let view = app
                    .get_webview("main")
                    .ok_or("This window is no longer available.")?;
                let current = view
                    .url()
                    .map_err(|_| "Could not read the current address.")?;
                view.navigate(current)
                    .map_err(|_| "Could not reload OpenClaw. Open Connection Settings to retry.")?;
                Ok(true)
            }
        }
    }

    pub fn suspend_document(&self, app: &AppHandle, label: &str) {
        if let Ok(mut state) = self.routing.lock() {
            state.suspend_document(label);
        }
        if label == "main" {
            app.state::<crate::native_browser_bridge::NativeBrowserBridgeState>()
                .clear(app);
        }
    }

    pub fn authorized_source(&self, label: &str, url: &Url) -> bool {
        if label == SETTINGS {
            return local_settings_url(url);
        }
        if local_settings_url(url)
            && self.routing.lock().is_ok_and(|state| {
                state
                    .windows
                    .get(label)
                    .is_some_and(|route| route.recovery.is_some())
            })
        {
            return true;
        }
        self.routing.lock().is_ok_and(|state| {
            state
                .windows
                .get(label)
                .and_then(|route| route.document.as_ref())
                .is_some_and(|doc| {
                    doc.phase != NavigationPhase::Failed && matches_route(url, &doc.url)
                })
        })
    }

    fn profile_source(&self, view: &Webview) -> bool {
        view.url().is_ok_and(|url| local_settings_url(&url))
            && (view.label() == SETTINGS
                || self.routing.lock().is_ok_and(|state| {
                    state
                        .windows
                        .get(view.label())
                        .is_some_and(|route| route.recovery.is_some())
                }))
    }

    pub fn prepare_document(
        &self,
        app: &AppHandle,
        label: &str,
        target_id: &str,
        url: &Url,
    ) -> Result<DocumentRegistration, String> {
        if !crate::external_browser_url_allowed(url) {
            return Err("Invalid Gateway address.".into());
        }
        let origin = url.origin().ascii_serialization();
        let grant = {
            let state = self.routing.lock().map_err(|_| STALE)?;
            !state.granted.contains(&(label.to_string(), origin.clone()))
        };
        if grant {
            app.add_capability(
                CapabilityBuilder::new(format!("gateways-{}", uuid::Uuid::new_v4()))
                    .local(false)
                    .remote(format!("{origin}/*"))
                    .webview(label)
                    .permission("allow-gateway-request"),
            )
            .map_err(|_| "Could not enable Gateway selection in this window.")?;
            self.routing
                .lock()
                .map_err(|_| STALE)?
                .granted
                .insert((label.to_string(), origin));
        }
        let lifetime = uuid::Uuid::new_v4().to_string();
        let profile_revision = if target_id == PRIMARY
            || self
                .routing
                .lock()
                .map_err(|_| STALE)?
                .discovered
                .contains_key(target_id)
        {
            None
        } else {
            Some(self.profiles.get(target_id)?.revision)
        };
        #[cfg(target_os = "linux")]
        let profile_data = match profile_revision {
            Some(_) => Some(private_profile_dir(
                self.profiles
                    .browser_data_dir(&profile_browser_root(app)?, target_id)?,
            )?),
            None => None,
        };
        #[cfg(target_os = "windows")]
        let browser_data = if isolated_browser_document(label, target_id) {
            let parent = app
                .path()
                .app_cache_dir()
                .map_err(|_| "Could not locate private Gateway browser storage.")?
                .join("gateway-webviews");
            Some(TemporaryBrowserData::create(
                &parent,
                Arc::clone(&self.browser_cleanup),
            )?)
        } else {
            None
        };
        {
            let mut state = self.routing.lock().map_err(|_| STALE)?;
            let primary_generation = (target_id == PRIMARY).then_some(state.primary_generation);
            let native_auth =
                target_id == PRIMARY && state.primary_ownership == Some(GatewayOwnership::Remote);
            #[cfg(target_os = "linux")]
            if label == "main" {
                state.remote_main_owner = native_auth
                    .then(|| app.state::<crate::gateway_ws::GatewayClient>().generation());
            }
            let route = state.windows.entry(label.to_string()).or_default();
            let completion = route
                .pending
                .as_ref()
                .filter(|pending| {
                    pending.intent.target == target_id && pending.action == PendingAction::Switch
                })
                .map(|pending| pending.completion)
                .or_else(|| {
                    (route.target == target_id)
                        .then(|| route.document.as_ref().and_then(|doc| doc.completion))
                        .flatten()
                })
                .unwrap_or_default();
            route.generation = route.generation.wrapping_add(1);
            route.pending = None;
            route.target = target_id.to_string();
            route.primary_generation = primary_generation;
            route.recovery = None;
            route.document = Some(Document {
                lifetime: lifetime.clone(),
                nonce: None,
                url: url.clone(),
                navigation_url: Url::parse("about:blank").expect("blank URL"),
                native_auth,
                phase: NavigationPhase::Preparing,
                navigation: 0,
                native_navigation: None,
                queued_url: Some(url.clone()),
                completion: Some(completion),
                profile_revision,
                #[cfg(target_os = "windows")]
                _browser_data: browser_data.clone(),
            });
        }
        let config = json!({ "origin":url.origin().ascii_serialization(), "base":url.path().trim_end_matches('/'), "snapshot":self.snapshot(label) });
        Ok(DocumentRegistration {
            app: app.clone(),
            label: label.to_string(),
            script: format!(
                "{}\n({})({config});",
                include_str!("../../ui/gateway-notice.js"),
                include_str!("../../ui/gateway-switch.js")
            ),
            lifetime,
            #[cfg(target_os = "windows")]
            browser_data,
            #[cfg(target_os = "linux")]
            profile_data,
        })
    }

    pub fn page_load(&self, webview: Webview, lifetime: &str, url: &Url, started: bool) {
        if !started || url.as_str() == "about:blank" {
            return;
        }
        let current = self.routing.lock().is_ok_and(|mut state| {
            let Some(doc) = state
                .windows
                .get_mut(webview.label())
                .and_then(|route| route.document.as_mut())
            else {
                return false;
            };
            if doc.lifetime != lifetime || doc.phase != NavigationPhase::Active {
                return false;
            }
            doc.nonce = None;
            true
        });
        if current {
            crate::window_chrome::loading(&webview);
        }
    }

    /// External package links reuse the selected document; they never connect or install.
    /// Called on the main thread, like the existing dashboard navigation owner.
    pub(crate) fn open_clawhub_review(
        &self,
        app: &AppHandle,
        review: &crate::deep_links::ClawHubReview,
    ) -> Result<(), String> {
        const UNAVAILABLE: &str =
            "Connect to a Gateway in the main window, then open the ClawHub link again.";
        if !self.ready_document(app, "main") {
            return Err(UNAVAILABLE.into());
        }
        let target = {
            let state = self.routing.lock().map_err(|_| STALE)?;
            if state.closing {
                return Err(STALE.into());
            }
            let document = state
                .windows
                .get("main")
                .and_then(|route| route.document.as_ref())
                .filter(|document| document.phase == NavigationPhase::Active)
                .ok_or(UNAVAILABLE)?;
            review.dashboard_url(&document.url)
        };
        let view = app.get_webview("main").ok_or(UNAVAILABLE)?;
        self.navigate_document(&view, target)?;
        Ok(())
    }

    pub fn navigate_document(&self, view: &Webview, url: Url) -> Result<bool, String> {
        let queued = {
            let mut state = self.routing.lock().map_err(|_| STALE)?;
            let Some(doc) = state
                .windows
                .get_mut(view.label())
                .and_then(|route| route.document.as_mut())
            else {
                return Ok(false);
            };
            if doc.phase == NavigationPhase::Preparing {
                doc.queued_url = Some(url.clone());
                true
            } else {
                false
            }
        };
        if !queued {
            view.navigate(url)
                .map_err(|_| "Could not navigate the Gateway document.")?;
        }
        Ok(true)
    }

    fn remember_now(&self, id: Option<&str>) -> Result<(), String> {
        let mut state = self.routing.lock().map_err(|_| STALE)?;
        state.selection_sequence = state.selection_sequence.wrapping_add(1);
        state.selection_target = Some(id.unwrap_or(PRIMARY).to_string());
        drop(state);
        self.profiles.remember(id)
    }

    fn authorize(&self, webview: &Webview, token: &str) -> Result<DocumentAuthority, String> {
        let url = webview.url().map_err(|_| STALE)?;
        let state = self.routing.lock().map_err(|_| STALE)?;
        let doc = state
            .windows
            .get(webview.label())
            .and_then(|route| route.document.as_ref())
            .ok_or(STALE)?;
        if doc.nonce.as_deref() != Some(token) || !matches_route(&url, &doc.url) {
            return Err(STALE.into());
        }
        Ok(DocumentAuthority {
            label: webview.label().to_string(),
            lifetime: doc.lifetime.clone(),
            nonce: token.to_string(),
        })
    }

    fn ready_document(&self, app: &AppHandle, label: &str) -> bool {
        let token = self.routing.lock().ok().and_then(|state| {
            state
                .windows
                .get(label)
                .and_then(|route| route.document.as_ref())
                .and_then(|doc| doc.nonce.clone())
        });
        let Some(token) = token else {
            return false;
        };
        app.get_webview(label)
            .is_some_and(|view| self.authorize(&view, &token).is_ok())
    }

    pub fn closed(&self, app: &AppHandle, label: &str) {
        let retired = self
            .routing
            .lock()
            .ok()
            .and_then(|mut state| {
                state.retire_initial_document(label);
                state.windows.remove(label)
            })
            .and_then(|route| route.tunnel);
        retire_tunnel(app, retired);
    }

    pub fn cancel_pending(&self, app: &AppHandle, label: &str) {
        if let Ok(mut state) = self.routing.lock() {
            if label == "main" {
                state.explicit_selection();
            }
            state.cancel(label);
        }
        schedule_primary_refresh(app, label);
    }

    fn commit_tunnel(
        &self,
        app: &AppHandle,
        label: &str,
        tunnel: Option<SshTunnel>,
    ) -> Result<(), String> {
        let transferred = {
            let mut state = self.routing.lock().map_err(|_| STALE)?;
            match state.windows.get_mut(label) {
                Some(route) => Ok(std::mem::replace(&mut route.tunnel, tunnel)),
                None => Err(tunnel),
            }
        };
        let (retired, result) = match transferred {
            Ok(retired) => (retired, Ok(())),
            Err(unpublished) => (unpublished, Err(STALE.to_string())),
        };
        retire_tunnel(app, retired);
        result
    }

    pub fn shutdown(&self, app: &AppHandle) {
        #[cfg(target_os = "windows")]
        let isolated = self
            .routing
            .lock()
            .map(|state| {
                state
                    .windows
                    .iter()
                    .filter(|(_, route)| {
                        route
                            .document
                            .as_ref()
                            .is_some_and(|document| document._browser_data.is_some())
                    })
                    .map(|(label, _)| label.clone())
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
        let retired = if let Ok(mut state) = self.routing.lock() {
            state.closing = true;
            std::mem::take(&mut state.windows)
                .into_values()
                .filter_map(|route| route.tunnel)
                .collect::<Vec<_>>()
        } else {
            Vec::new()
        };
        for tunnel in retired {
            retire_tunnel(app, Some(tunnel));
        }
        #[cfg(target_os = "windows")]
        for label in isolated {
            if let Some(view) = app.get_webview(&label) {
                let _ = view.close();
            }
        }
    }

    pub fn wait_closed(&self) {
        if let Ok(mut state) = self.routing.lock() {
            while state.preparing > 0 {
                let Ok(next) = self.idle.wait(state) else {
                    return;
                };
                state = next;
            }
        }
        #[cfg(target_os = "windows")]
        self.browser_cleanup.wait();
    }

    fn snapshot(&self, label: &str) -> Value {
        let profiles = self.profiles.list().unwrap_or_default();
        let Ok(state) = self.routing.lock() else {
            return json!({"gateways":[],"currentId":PRIMARY});
        };
        let mut gateways = vec![
            json!({"id":PRIMARY,"name":"Primary Gateway","kind":state.primary_kind(),"isPrimary":true,"canPromote":false,"health":"unknown"}),
        ];
        gateways.extend(profiles.into_iter().map(|profile| json!({"id":profile.id,"name":profile.name,"kind":"remote","isPrimary":false,"canPromote":profile.has_token,"health":"unknown"})));
        gateways.extend(state.discovered.iter().map(|(id,(name,_))| json!({"id":id,"name":name,"kind":"remote","isPrimary":false,"canPromote":false,"health":"unknown"})));
        let current = state
            .windows
            .get(label)
            .map(|route| route.target.as_str())
            .filter(|id| !id.is_empty())
            .unwrap_or(PRIMARY);
        json!({"gateways":gateways,"currentId":current})
    }

    pub fn publish(&self, app: &AppHandle) {
        let handle = app.clone();
        let _ = app
            .run_on_main_thread(move || handle.state::<GatewayWindows>().publish_current(&handle));
    }

    fn publish_current(&self, app: &AppHandle) {
        let documents = self
            .routing
            .lock()
            .map(|state| {
                state
                    .windows
                    .iter()
                    .filter_map(|(label, route)| {
                        route
                            .document
                            .as_ref()
                            .filter(|doc| doc.nonce.is_some())
                            .map(|doc| (label.clone(), doc.clone()))
                    })
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
        for (label, doc) in documents {
            if let Some(view) = app.get_webview(&label) {
                let snapshot = self.snapshot(&label);
                #[cfg(target_os = "linux")]
                let snapshot = {
                    let mut snapshot = snapshot;
                    if let Some((_, Some(key))) =
                        self.microphone_target(app, &label, &doc.lifetime, &doc.url)
                    {
                        if let Ok(keys) = self.profiles.microphone_access() {
                            snapshot["microphoneAccessRemembered"] = json!(keys.contains(&key));
                        }
                    }
                    snapshot
                };
                let _ = view.eval(scoped_script(&doc, &format!("window.dispatchEvent(new CustomEvent('openclaw:native-gateways-changed',{{detail:{snapshot}}}));")));
            }
        }
        if let Ok(menus) = self.menus.lock() {
            for menu in menus.iter() {
                let _ = fill_menu(app, menu, &self.snapshot("main"));
            }
        }
    }
}

// Route publication and catalog changes run on the UI thread. Preparations may
// await SSH, but they must reacquire the live intent and profile revision there.
async fn on_main<T: Send + 'static>(
    app: &AppHandle,
    action: impl FnOnce(&AppHandle) -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    let handle = app.clone();
    app.run_on_main_thread(move || {
        let _ = tx.send(action(&handle));
    })
    .map_err(|_| STALE)?;
    rx.await.map_err(|_| STALE)?
}

struct Prepared {
    route: Route,
    profile_revision: Option<String>,
    primary_generation: Option<u64>,
    tunnel: Option<SshTunnel>,
}

struct WindowWork(AppHandle);

impl WindowWork {
    fn begin(app: &AppHandle) -> Result<Self, String> {
        let owner = app.state::<GatewayWindows>();
        let mut state = owner.routing.lock().map_err(|_| STALE)?;
        if state.closing {
            return Err(STALE.into());
        }
        state.preparing += 1;
        Ok(Self(app.clone()))
    }
}

fn retire_tunnel(app: &AppHandle, tunnel: Option<SshTunnel>) {
    let Some(tunnel) = tunnel else {
        return;
    };
    let owner = app.state::<GatewayWindows>();
    if let Ok(mut state) = owner.routing.lock() {
        state.preparing += 1;
    }
    let work = WindowWork(app.clone());
    tauri::async_runtime::spawn_blocking(move || {
        let _work = work;
        drop(tunnel);
    });
}

impl Drop for WindowWork {
    fn drop(&mut self) {
        let owner = self.0.state::<GatewayWindows>();
        if let Ok(mut state) = owner.routing.lock() {
            state.preparing -= 1;
            owner.idle.notify_all();
        };
    }
}

fn prepare(app: &AppHandle, intent: &Intent) -> Result<Prepared, String> {
    let owner = app.state::<GatewayWindows>();
    let state = owner.routing.lock().map_err(|_| STALE)?;
    if !state.current(intent) {
        return Err(STALE.into());
    }
    let primary = intent.target == PRIMARY;
    let route = if primary {
        Some(
            state.primary_route(
                app.try_state::<crate::gateway_ws::GatewayClient>()
                    .as_deref(),
            )?,
        )
    } else {
        state.discovered.get(&intent.target).map(|(_, url)| Route {
            url: url.clone(),
            auth_script: None,
        })
    };
    if let Some(route) = route {
        return Ok(Prepared {
            route,
            profile_revision: None,
            primary_generation: primary.then_some(state.primary_generation),
            tunnel: None,
        });
    }
    drop(state);
    let profile = owner.profiles.get(&intent.target)?;
    let request = &profile.request;
    remote_gateway::validate_request(request)?;
    let (tunnel, gateway) = if request.transport == "ssh" {
        let (tunnel, url) = remote_gateway::start_tunnel(request, None, || {
            !owner
                .routing
                .lock()
                .is_ok_and(|state| state.current(intent))
        })?;
        (Some(tunnel), url)
    } else {
        (
            None,
            remote_gateway::normalize_gateway_url(
                request.url.as_deref().ok_or("Enter the Gateway URL.")?,
            )?,
        )
    };
    let url = remote_gateway::dashboard_url(&gateway)?;
    let auth_script = Some(crate::native_auth_initialization_script(
        &url, &gateway, request, false,
    )?);
    Ok(Prepared {
        route: Route { url, auth_script },
        profile_revision: Some(profile.revision),
        primary_generation: None,
        tunnel,
    })
}

fn revision_current(owner: &GatewayWindows, id: &str, revision: Option<&str>) -> bool {
    revision.is_none_or(|revision| {
        owner
            .profiles
            .get(id)
            .is_ok_and(|current| current.revision == revision)
    })
}

fn source_current(app: &AppHandle, owner: &GatewayWindows, intent: &Intent) -> bool {
    intent.source_url.as_ref().is_none_or(|expected| {
        app.get_webview(&intent.label)
            .is_some_and(|view| view.url().is_ok_and(|url| url == *expected))
    }) && intent.source.as_ref().is_none_or(|source| {
        app.get_webview(&source.label).is_some_and(|view| {
            owner
                .authorize(&view, &source.nonce)
                .is_ok_and(|authority| authority.lifetime == source.lifetime)
        })
    })
}

fn schedule_selection(app: &AppHandle, intent: Intent) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let _ = select_intent(app, intent, true).await;
    });
}

async fn select_intent(app: AppHandle, intent: Intent, report_error: bool) -> Result<(), String> {
    let preparing_app = app.clone();
    let preparing_intent = intent.clone();
    let _work = WindowWork::begin(&app)?;
    let prepared =
        tauri::async_runtime::spawn_blocking(move || prepare(&preparing_app, &preparing_intent))
            .await
            .map_err(|_| "Could not prepare the Gateway window.".to_string())
            .and_then(|result| result);
    let mut prepared = match prepared {
        Ok(prepared) => prepared,
        Err(error) => {
            fail_selection(&app, &intent, &error, report_error).await;
            return Err(error);
        }
    };
    let pending = Arc::new(Mutex::new(prepared.tunnel.take()));
    let publishing = Arc::clone(&pending);
    let cleanup = intent.clone();
    let result = on_main(&app, move |app| {
        let owner = app.state::<GatewayWindows>();
        let current = {
            let state = owner.routing.lock().map_err(|_| STALE)?;
            state.current(&intent)
                && prepared
                    .primary_generation
                    .is_none_or(|generation| generation == state.primary_generation)
        };
        if !current {
            return Err(STALE.into());
        }
        let feedback_label = report_error.then(|| intent.label.clone());
        let result: Result<(), String> = (|| {
            if !source_current(app, &owner, &intent)
                || !revision_current(&owner, &intent.target, prepared.profile_revision.as_deref())
                || app.get_window(&intent.label).is_none()
            {
                return Err(STALE.into());
            }
            if intent.target == PRIMARY {
                let state = owner.routing.lock().map_err(|_| STALE)?;
                prepared.route = state.primary_route(
                    app.try_state::<crate::gateway_ws::GatewayClient>()
                        .as_deref(),
                )?;
            }
            if intent
                .navigation_url
                .as_ref()
                .is_some_and(|url| !matches_route(url, &prepared.route.url))
            {
                return Err(STALE.into());
            }
            let view = replace_document(app, &intent.label, &intent.target, prepared.route)?;
            if let Some(url) = intent.navigation_url {
                owner.navigate_document(&view, url)?;
            }
            owner.commit_tunnel(
                app,
                &intent.label,
                publishing.lock().map_err(|_| STALE)?.take(),
            )?;
            owner.publish(app);
            Ok(())
        })();
        if let (Some(label), Err(error)) = (feedback_label, &result) {
            show_error(app, &label, error);
        }
        result
    })
    .await;
    let leftover = pending.lock().map_err(|_| STALE)?.take();
    retire_tunnel(&app, leftover);
    if let Err(error) = &result {
        fail_selection(&app, &cleanup, error, false).await;
    }
    result
}

fn cancel_intent(app: &AppHandle, intent: &Intent) {
    let owner = app.state::<GatewayWindows>();
    if let Ok(mut state) = owner.routing.lock() {
        state.cancel_intent(intent);
    };
    schedule_primary_refresh(app, &intent.label);
    let failed = owner.routing.lock().ok().and_then(|state| {
        state
            .windows
            .get(&intent.label)
            .and_then(|route| route.document.as_ref())
            .filter(|doc| doc.phase == NavigationPhase::Failed)
            .and_then(|doc| state.document_event(&intent.label, &doc.lifetime))
    });
    if let Some(event) = failed {
        schedule_document_failure(app, event);
    }
}

fn schedule_document_success(app: &AppHandle, event: DocumentEvent, ready: DocumentReady) {
    let app = app.clone();
    // Native callbacks can run inside WebView construction or navigation.
    // Finish on a later main-thread turn after the native callback returns.
    tauri::async_runtime::spawn(async move {
        let _ = on_main(&app, move |app| finish_document(app, event, ready)).await;
    });
}

fn finish_document(
    app: &AppHandle,
    event: DocumentEvent,
    ready: DocumentReady,
) -> Result<(), String> {
    let owner = app.state::<GatewayWindows>();
    let (target, profile_revision) = {
        let state = owner.routing.lock().map_err(|_| STALE)?;
        let Some((route, doc)) = state.current_document(&event) else {
            return Ok(());
        };
        (route.target.clone(), doc.profile_revision.clone())
    };
    if !revision_current(&owner, &target, profile_revision.as_deref()) {
        let failed =
            owner.routing.lock().ok().and_then(|mut state| {
                state.document_failed(&event.label, &event.document_lifetime)
            });
        if let Some(failed) = failed {
            schedule_document_failure(app, failed);
        }
        return Ok(());
    }
    let webview = app.get_webview(&event.label).ok_or(STALE)?;
    let url = webview.url().map_err(|_| STALE)?;
    let completed = owner
        .routing
        .lock()
        .map_err(|_| STALE)?
        .complete_document(&event, &url);
    let Some((doc, completion, notice)) = completed else {
        return Ok(());
    };
    let sequence = owner.routing.lock().map_err(|_| STALE)?.selection_sequence;
    if completion.remembers(sequence) {
        if let Err(error) = owner
            .profiles
            .remember(profile_revision.is_some().then_some(target.as_str()))
        {
            show_error(app, &event.label, &error);
        }
    }
    let detail = json!({"token":doc.nonce,"snapshot":owner.snapshot(&event.label)});
    let notice = notice
        .map(|message| notice_script(&message))
        .unwrap_or_default();
    let ready_script = format!("window.dispatchEvent(new CustomEvent('openclaw:gateway-ready',{{detail:{detail}}}));{notice}");
    let _ = webview.eval(scoped_script(&doc, &ready_script));
    if completion.presents(sequence) {
        let _ = webview.window().show();
        let _ = webview.window().set_focus();
    }
    ready(&webview);
    owner.publish(app);
    if event.label == "main" {
        startup(app);
    }
    Ok(())
}

fn schedule_document_failure(app: &AppHandle, event: DocumentEvent) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let _ = on_main(&app, move |app| {
            let owner = app.state::<GatewayWindows>();
            let recovery = owner
                .routing
                .lock()
                .map_err(|_| STALE)?
                .begin_document_recovery(&event);
            let Some((intent, present)) = recovery else {
                return Ok(());
            };
            if let Some(view) = app.get_webview(&event.label) {
                crate::window_chrome::loading(&view);
            }
            if intent.target == PRIMARY {
                owner.commit_tunnel(app, &event.label, None)?;
                let result =
                    crate::recover_primary_navigation(app, &event.label, LOAD_FAILURE, present);
                owner
                    .routing
                    .lock()
                    .map_err(|_| STALE)?
                    .cancel_intent(&intent);
                result?;
            } else {
                open_profile_recovery(app, &intent, LOAD_FAILURE)?;
                if present {
                    if let Some(window) = app.get_window(&event.label) {
                        let _ = window.show();
                        let _ = window.set_focus();
                    }
                }
            }
            Ok(())
        })
        .await;
    });
}

async fn fail_selection(app: &AppHandle, intent: &Intent, error: &str, report_error: bool) {
    let failed = intent.clone();
    let error = error.to_string();
    let _ = on_main(app, move |app| {
        let owner = app.state::<GatewayWindows>();
        let recovery = {
            let mut state = owner.routing.lock().map_err(|_| STALE)?;
            if !state.current(&failed) {
                return Ok(());
            }
            let route = state.windows.get_mut(&failed.label).ok_or(STALE)?;
            if route.recovery.is_some() {
                route.notice = Some(error.clone());
            }
            route.recovery.is_some()
        };
        if recovery {
            publish_recovery(app, &failed.label);
        }
        if report_error {
            show_error(app, &failed.label, &error);
        }
        Ok(())
    })
    .await;
    cancel_intent(app, intent);
}

fn publish_recovery(app: &AppHandle, label: &str) {
    let owner = app.state::<GatewayWindows>();
    let config=owner.routing.lock().ok().and_then(|state|state.windows.get(label).filter(|route|route.recovery.is_some()).map(|route|json!({
        "id":(route.target!=PRIMARY).then_some(&route.target),"error":route.notice.as_deref().unwrap_or("")
    })));
    let Some(config) = config else {
        return;
    };
    let Some(view) = app.get_webview(label) else {
        return;
    };
    let Ok(url) = view.url() else {
        return;
    };
    if !local_settings_url(&url) {
        return;
    }
    let expected = json!(url.as_str());
    let _=view.eval(format!("if(window===window.top && location.href==={expected}) {{window.__OPENCLAW_GATEWAY_RECOVERY__={config};window.dispatchEvent(new CustomEvent('openclaw:gateway-recovery',{{detail:{config}}}));}}"));
}

fn notify_profile_view(view: &Webview, detail: &Value) {
    let app = view.app_handle();
    if !app.state::<GatewayWindows>().profile_source(view) {
        return;
    }
    let Ok(url) = view.url() else {
        return;
    };
    let expected = json!(url.as_str());
    let _=view.eval(format!("if(window===window.top && location.href==={expected}) window.dispatchEvent(new CustomEvent('openclaw:gateway-profiles-changed',{{detail:{detail}}}));"));
}

pub(crate) fn publish_profile_catalog(
    app: &AppHandle,
    source: &str,
    previous_id: Option<&str>,
    id: Option<&str>,
) {
    let mut detail = serde_json::Map::new();
    if let Some(id) = previous_id {
        detail.insert("previousId".into(), json!(id));
    }
    if let Some(id) = id {
        detail.insert("id".into(), json!(id));
    }
    let detail = Value::Object(detail);
    let owner = app.state::<GatewayWindows>();
    let mut labels = vec![SETTINGS.to_string()];
    if let Ok(state) = owner.routing.lock() {
        labels.extend(
            state
                .windows
                .iter()
                .filter(|(_, route)| route.recovery.is_some())
                .map(|(label, _)| label.clone()),
        );
    }
    for label in labels {
        if label != source {
            if let Some(view) = app.get_webview(&label) {
                notify_profile_view(&view, &detail);
            }
        }
    }
}

fn open_profile_recovery(app: &AppHandle, intent: &Intent, error: &str) -> Result<(), String> {
    let owner = app.state::<GatewayWindows>();
    let label = &intent.label;
    let target = owner
        .profiles
        .list()
        .ok()
        .and_then(|profiles| {
            profiles
                .into_iter()
                .find(|profile| profile.id == intent.target)
        })
        .map(|profile| profile.id);
    let window = app.get_window(label).ok_or(STALE)?;
    let reuse = owner
        .routing
        .lock()
        .map_err(|_| STALE)?
        .windows
        .get(label)
        .is_some_and(|route| route.recovery.is_some())
        && app
            .get_webview(label)
            .is_some_and(|view| view.url().is_ok_and(|url| local_settings_url(&url)));
    let retired = owner
        .routing
        .lock()
        .map_err(|_| STALE)?
        .enter_profile_recovery(intent, target.as_deref())?;
    retire_tunnel(app, retired);
    if let Some(route) = owner
        .routing
        .lock()
        .map_err(|_| STALE)?
        .windows
        .get_mut(label)
    {
        route.notice = Some(error.to_string());
    }
    if reuse {
        publish_recovery(app, label);
        return Ok(());
    }
    if label == "main" {
        app.state::<crate::native_browser_bridge::NativeBrowserBridgeState>()
            .clear(app);
    }
    retire_document(app, label, "Could not close the retired Gateway document.")?;
    let capability = CapabilityBuilder::new(format!("gateway-recovery-{}", uuid::Uuid::new_v4()))
        .local(true)
        .webview(label)
        .permission("allow-gateway-profile-request")
        .permission("allow-window-chrome-request");
    #[cfg(not(target_os = "macos"))]
    let capability = capability.permission("allow-window-chrome-drag");
    app.add_capability(capability)
        .map_err(|_| "Could not enable Gateway recovery controls.")?;
    let config = json!({"id":target,"error":error});
    let script = format!(
        "{}\nif(window===window.top) window.__OPENCLAW_GATEWAY_RECOVERY__={config};",
        crate::window_chrome::initialization_script(None, false)
    );
    let recovery_label = label.to_string();
    let builder = WebviewBuilder::new(label, WebviewUrl::App("gateways.html".into()))
        .initialization_script(script)
        .on_navigation(local_settings_url)
        .on_page_load(move |view, payload| {
            if matches!(payload.event(), PageLoadEvent::Finished) {
                publish_recovery(view.app_handle(), &recovery_label);
            }
        })
        .auto_resize();
    let size = window
        .inner_size()
        .map_err(|_| "Could not measure the recovery window.")?;
    let view=window.add_child(builder,LogicalPosition::new(0,0),size).map_err(|_|"Could not open Gateway recovery. Use Manage Gateways from the native menu to fix this connection.")?;
    #[cfg(target_os = "macos")]
    crate::window_chrome_macos::install_webview(&view)
        .map_err(|_| "Could not prepare recovery window controls.")?;
    crate::window_chrome::observe_history(&view);
    Ok(())
}

fn schedule_primary_refresh(app: &AppHandle, label: &str) {
    let app_handle = app.clone();
    let label = label.to_string();
    let _ = app.run_on_main_thread(move || {
        if let Err(error) = reconcile_primary(&app_handle, &label) {
            show_error(&app_handle, &label, &error);
        }
    });
}

fn reconcile_primary(app: &AppHandle, label: &str) -> Result<(), String> {
    let owner = app.state::<GatewayWindows>();
    let (route, document_url) = {
        let state = owner.routing.lock().map_err(|_| STALE)?;
        if !state.needs_primary_refresh(label) {
            return Ok(());
        }
        (
            state.primary_route(
                app.try_state::<crate::gateway_ws::GatewayClient>()
                    .as_deref(),
            )?,
            state
                .windows
                .get(label)
                .and_then(|route| route.document.as_ref())
                .map(|document| document.url.clone()),
        )
    };
    let current = app.get_webview(label).and_then(|view| view.url().ok());
    let destination = document_url
        .as_ref()
        .zip(current.as_ref())
        .and_then(|(base, current)| route.retained_destination(base, current));
    let allowed = current.as_ref().is_some_and(|url| match &document_url {
        Some(expected) => matches_route(url, expected),
        None => {
            label == "main"
                && app
                    .state::<crate::DesktopState>()
                    .main_window_has_local_url(url)
                && !app
                    .state::<crate::DesktopState>()
                    .main_window_has_connection_settings_url(url)
        }
    });
    if !allowed {
        return Ok(());
    }
    let view = replace_document(app, label, PRIMARY, route)?;
    if let Some(destination) = destination {
        owner.navigate_document(&view, destination)?;
    }
    owner.commit_tunnel(app, label, None)?;
    Ok(())
}

fn retire_document(app: &AppHandle, label: &str, error: &str) -> Result<(), String> {
    if let Some(previous) = app.get_webview(label) {
        crate::window_chrome::loading(&previous);
        #[cfg(target_os = "linux")]
        crate::native_browser::hide_tabs_before_dashboard_replacement(&previous);
        previous.close().map_err(|_| error)?;
    }
    Ok(())
}

fn replace_document(
    app: &AppHandle,
    label: &str,
    target: &str,
    route: Route,
) -> Result<Webview, String> {
    if label == "main" {
        return crate::replace_dashboard_webview(app, route.url, route.auth_script, target);
    }
    let owner = app.state::<GatewayWindows>();
    let window = app.get_window(label).ok_or(STALE)?;
    retire_document(app, label, "Could not switch this window to the Gateway.")?;
    let size = window
        .inner_size()
        .map_err(|_| "Could not measure the Gateway window.")?;
    crate::window_chrome::grant(app, label, &route.url)?;
    let registration = owner.prepare_document(app, label, target, &route.url)?;
    let script = format!(
        "{}\n{}\n{}",
        route.auth_script.unwrap_or_default(),
        crate::window_chrome::initialization_script(Some(&route.url), false),
        registration.script
    );
    let browser_app = app.clone();
    let page_registration = registration.clone();
    let builder = registration
        .configure(WebviewBuilder::new(label, registration.initial_url()).incognito(true))
        .initialization_script(script)
        .auto_resize()
        .on_new_window(move |url, _| {
            crate::open_external_browser(&browser_app, &url);
            NewWindowResponse::Deny
        })
        .on_page_load(move |view, payload| {
            page_registration.page_load(
                view,
                payload.url(),
                matches!(payload.event(), PageLoadEvent::Started),
            );
        });
    let view = window
        .add_child(builder, LogicalPosition::new(0, 0), size)
        .map_err(|_| "Could not open OpenClaw for this Gateway.")?;
    #[cfg(target_os = "macos")]
    crate::window_chrome_macos::install_webview(&view)
        .map_err(|_| "Could not prepare Gateway window controls.")?;
    crate::window_chrome::observe_history(&view);
    registration.start(view.clone(), |_| {});
    Ok(view)
}

enum WindowSelection {
    Current { label: String, remember: bool },
    New,
    Reuse,
}

async fn select_window(
    app: AppHandle,
    target: String,
    source: Option<DocumentAuthority>,
    selection: WindowSelection,
) -> Result<(), String> {
    let (label, intent, created) = on_main(&app, move |app| {
        let owner = app.state::<GatewayWindows>();
        let remember = match &selection {
            WindowSelection::Current { label, remember } => {
                if app.get_window(label).is_none() {
                    return Err(STALE.into());
                }
                *remember
            }
            WindowSelection::New | WindowSelection::Reuse => true,
        };
        if let Some(source) = &source {
            let view = app.get_webview(&source.label).ok_or(STALE)?;
            if owner.authorize(&view, &source.nonce)?.lifetime != source.lifetime {
                return Err(STALE.into());
            }
        }
        owner
            .routing
            .lock()
            .map_err(|_| STALE)?
            .explicit_selection();
        let (label, focus, created) = match selection {
            WindowSelection::Current { label, .. } => (label, None, false),
            WindowSelection::New | WindowSelection::Reuse => {
                let existing = if matches!(selection, WindowSelection::Reuse) {
                    owner
                        .routing
                        .lock()
                        .map_err(|_| STALE)?
                        .window_for_target(&target)
                } else {
                    None
                };
                if let Some(window) = existing.and_then(|label| app.get_window(&label)) {
                    (window.label().to_string(), Some(window), false)
                } else {
                    let label = format!("gateway-{}", uuid::Uuid::new_v4());
                    let name = if target == PRIMARY {
                        "Primary Gateway".to_string()
                    } else if let Ok(profile) = owner.profiles.get(&target) {
                        profile.name
                    } else {
                        owner
                            .routing
                            .lock()
                            .map_err(|_| STALE)?
                            .discovered
                            .get(&target)
                            .map(|(name, _)| name.clone())
                            .ok_or("That Gateway is no longer available.")?
                    };
                    create_gateway_window(app, &label, &name)?;
                    (label, None, true)
                }
            }
        };
        let disposition = if created {
            SelectionDisposition::Replace
        } else {
            let force = if focus.is_some() {
                !owner.ready_document(app, &label)
            } else {
                !remember
            };
            owner
                .routing
                .lock()
                .map_err(|_| STALE)?
                .admit_selection(&label, &target, force, remember)
        };
        let intent = match disposition {
            SelectionDisposition::Pending => None,
            SelectionDisposition::Reuse => {
                if let Some(window) = focus {
                    present_window(&window, "Gateway")?;
                }
                if let Err(error) =
                    owner.remember_now(target.starts_with("manual-").then_some(&target))
                {
                    show_error(app, &label, &error);
                }
                None
            }
            SelectionDisposition::Replace => {
                let mut state = owner.routing.lock().map_err(|_| STALE)?;
                let intent = state.begin(&label, &target, source).intent.clone();
                state.upgrade_selection(&intent, remember);
                Some(intent)
            }
        };
        Ok((label, intent, created))
    })
    .await?;
    let Some(intent) = intent else {
        return Ok(());
    };
    let result = select_intent(app.clone(), intent, false).await;
    if created && result.is_err() {
        let _ = on_main(&app, move |app| {
            let owner = app.state::<GatewayWindows>();
            let unused = owner
                .routing
                .lock()
                .map_err(|_| STALE)?
                .windows
                .get(&label)
                .is_some_and(|route| {
                    route.document.is_none() && route.pending.is_none() && route.recovery.is_none()
                });
            if unused {
                close_window(app, &label);
            }
            Ok(())
        })
        .await;
    }
    result
}

fn create_gateway_window(app: &AppHandle, label: &str, name: &str) -> Result<(), String> {
    let window = WindowBuilder::new(app, label)
        .title(format!("{name} — {}", app.package_info().name))
        .inner_size(1100.0, 780.0)
        .min_inner_size(720.0, 520.0)
        .visible(false)
        .build()
        .map_err(|_| "Could not create the Gateway window.")?;
    crate::window_chrome::install(&window)
        .map_err(|_| "Could not prepare Gateway window controls.".to_string())
}

fn present_window(window: &tauri::Window, name: &str) -> Result<(), String> {
    window
        .show()
        .map_err(|_| format!("Could not show the {name} window."))?;
    let _ = window.unminimize();
    window
        .set_focus()
        .map_err(|_| format!("Could not focus the {name} window."))
}

fn close_window(app: &AppHandle, label: &str) {
    app.state::<GatewayWindows>().closed(app, label);
    if let Some(window) = app.get_window(label) {
        let _ = window.close();
    }
}

pub(crate) fn show_primary(app: &AppHandle, focus: bool) -> Result<(), String> {
    let owner = app.state::<GatewayWindows>();
    let available = {
        let state = owner.routing.lock().map_err(|_| STALE)?;
        if state.closing {
            return Err(STALE.into());
        }
        state.primary.is_some()
    };
    if !available {
        crate::tray::open_dashboard(app);
        return Ok(());
    }
    present_primary(app, None, focus)
}

#[cfg(target_os = "linux")]
pub(crate) fn show_primary_route(app: &AppHandle, target: Option<Url>) -> Result<(), String> {
    present_primary(app, target, true)
}

fn present_primary(app: &AppHandle, mut target: Option<Url>, focus: bool) -> Result<(), String> {
    let owner = app.state::<GatewayWindows>();
    let (primary, generation, existing) = {
        let mut state = owner.routing.lock().map_err(|_| STALE)?;
        if state.closing {
            return Err(STALE.into());
        }
        let primary = state.primary_route(
            app.try_state::<crate::gateway_ws::GatewayClient>()
                .as_deref(),
        )?;
        if target
            .as_ref()
            .is_some_and(|target| !matches_route(target, &primary.url))
        {
            return Err("This session no longer belongs to the Primary Gateway.".into());
        }
        state.explicit_selection();
        (primary, state.primary_generation, state.primary_window())
    };
    let (label, replace, created) =
        match existing.filter(|(label, _)| app.get_window(label).is_some()) {
            Some((label, replace)) => {
                let replace = replace || !owner.ready_document(app, &label);
                (label, replace, false)
            }
            None => {
                let label = format!("gateway-{}", uuid::Uuid::new_v4());
                create_gateway_window(app, &label, "Primary Gateway")?;
                (label, true, true)
            }
        };
    let result: Result<(), String> = (|| {
        owner.cancel_pending(app, &label);
        if replace && primary.auth_script.is_none() {
            if let Some(target) = &mut target {
                // Local dashboard bootstrap consumes the CLI's #token. A new
                // private window must receive it on its first session page.
                if target.fragment().is_none() {
                    target.set_fragment(primary.url.fragment());
                }
            }
        }
        let view = if replace || app.get_webview(&label).is_none() {
            replace_document(app, &label, PRIMARY, primary)?
        } else {
            app.get_webview(&label).ok_or(STALE)?
        };
        owner.commit_tunnel(app, &label, None)?;
        {
            let state = owner.routing.lock().map_err(|_| STALE)?;
            if state.closing
                || state.primary_generation != generation
                || !state.windows.get(&label).is_some_and(|route| {
                    route.target == PRIMARY && route.primary_generation == Some(generation)
                })
            {
                return Err(STALE.into());
            }
        }
        if let Some(target) = target {
            if !view.url().is_ok_and(|url| url == target) {
                owner.navigate_document(&view, target)?;
            }
        }
        let window = view.window();
        if focus || !cfg!(target_os = "linux") {
            present_window(&window, "Primary Gateway")?;
        } else {
            #[cfg(target_os = "linux")]
            {
                use gtk::prelude::*;
                let dashboard = window.gtk_window().map_err(|error| error.to_string())?;
                if window.is_minimized().map_err(|error| error.to_string())? {
                    dashboard.hide();
                    dashboard.deiconify();
                }
                if !dashboard.is_visible() {
                    let focus_on_map = dashboard.gets_focus_on_map();
                    dashboard.set_focus_on_map(false);
                    dashboard.show();
                    dashboard.set_focus_on_map(focus_on_map);
                }
                if let Some(surface) = dashboard.window() {
                    surface.raise();
                }
            }
        }
        owner.publish(app);
        Ok(())
    })();
    if let Err(error) = &result {
        if created {
            close_window(app, &label);
        }
        show_error(app, "main", error);
    }
    result
}

pub(crate) fn restore_selected_main(app: &AppHandle) -> Result<(), String> {
    let view = app.get_webview("main").ok_or(STALE)?;
    let url = view.url().map_err(|_| STALE)?;
    if !app
        .state::<crate::DesktopState>()
        .main_window_has_connection_settings_url(&url)
    {
        return Err(EDITOR_CHANGED.into());
    }
    let intent = app
        .state::<GatewayWindows>()
        .routing
        .lock()
        .map_err(|_| STALE)?
        .reserve_saved_restore(url.clone());
    let Some(intent) = intent else {
        return Ok(());
    };
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        if let Err(error) = select_intent(app.clone(), intent, false).await {
            if error != STALE {
                if let Some(view) = app.get_webview("main") {
                    let expected = json!(url.as_str());
                    let notice = notice_script(&error);
                    let _ = view.eval(format!(
                        "if (window === window.top && location.href === {expected}) {{{notice}}}"
                    ));
                }
            }
        }
    });
    Ok(())
}

pub(crate) async fn open_discovered(app: AppHandle, url: Url, name: String) -> Result<(), String> {
    let id = crate::discovery::gateway_window_label(&url);
    let target = id.clone();
    on_main(&app, move |app| {
        app.state::<GatewayWindows>()
            .routing
            .lock()
            .map_err(|_| STALE)?
            .discovered
            .insert(id, (name, url));
        Ok(())
    })
    .await?;
    select_window(app, target, None, WindowSelection::Reuse).await
}

fn local_settings_url(url: &Url) -> bool {
    ((url.scheme() == "tauri" && url.host_str() == Some("localhost"))
        || (matches!(url.scheme(), "http" | "https") && url.host_str() == Some("tauri.localhost")))
        && url.path() == "/gateways.html"
}

pub(crate) fn open_settings(app: &AppHandle) -> Result<(), String> {
    app.state::<GatewayWindows>()
        .routing
        .lock()
        .map_err(|_| STALE)?
        .explicit_selection();
    schedule_primary_refresh(app, "main");
    if let Some(window) = app.get_window(SETTINGS) {
        if let Some(view) = app.get_webview(SETTINGS) {
            notify_profile_view(&view, &json!({}));
        }
        window
            .show()
            .map_err(|_| "Could not show Gateway settings.")?;
        return window
            .set_focus()
            .map_err(|_| "Could not focus Gateway settings.".into());
    }
    let window =
        tauri::WebviewWindowBuilder::new(app, SETTINGS, WebviewUrl::App("gateways.html".into()))
            .title(format!("Gateways — {}", app.package_info().name))
            .inner_size(800.0, 680.0)
            .min_inner_size(560.0, 480.0)
            .initialization_script(crate::window_chrome::initialization_script(None, false))
            .on_navigation(local_settings_url)
            .build()
            .map_err(|_| "Could not open Gateway settings.")?;
    crate::window_chrome::install(&window.as_ref().window())
        .map_err(|_| "Could not prepare Gateway settings controls.")?;
    #[cfg(target_os = "macos")]
    crate::window_chrome_macos::install_webview(window.as_ref())
        .map_err(|_| "Could not prepare Gateway settings controls.")?;
    Ok(())
}

fn authorize_control_auth(
    state: &Routing,
    source: &DocumentAuthority,
    url: &Url,
) -> Result<(), String> {
    let route = state.windows.get(&source.label).ok_or(STALE)?;
    let doc = route.document.as_ref().ok_or(STALE)?;
    if state.closing
        || state.primary_ownership != Some(GatewayOwnership::Remote)
        || route.target != PRIMARY
        || route.primary_generation != Some(state.primary_generation)
        || doc.phase != NavigationPhase::Active
        || doc.lifetime != source.lifetime
        || doc.nonce.as_deref() != Some(&source.nonce)
        || !matches_route(url, &doc.url)
    {
        return Err(STALE.into());
    }
    Ok(())
}

#[tauri::command]
pub(crate) async fn gateway_request(
    app: AppHandle,
    webview: Webview,
    message: Value,
    token: String,
) -> Result<Value, String> {
    let source = app.state::<GatewayWindows>().authorize(&webview, &token)?;
    let label = webview.label().to_string();
    let action = message
        .get("type")
        .and_then(Value::as_str)
        .ok_or("Missing Gateway action.")?;
    let target = message
        .get("id")
        .and_then(Value::as_str)
        .unwrap_or(PRIMARY)
        .to_string();
    match action {
        "connectAuth" => {
            let challenge: crate::gateway_control_auth::Challenge = serde_json::from_value(
                message
                    .get("challenge")
                    .cloned()
                    .ok_or("Missing native authentication challenge.")?,
            )
            .map_err(|_| "Invalid native authentication challenge.")?;
            challenge.validate()?;
            let client = app
                .state::<crate::gateway_ws::GatewayClient>()
                .inner()
                .clone();
            let generation = client.generation();
            {
                let owner = app.state::<GatewayWindows>();
                let state = owner.routing.lock().map_err(|_| STALE)?;
                authorize_control_auth(&state, &source, &webview.url().map_err(|_| STALE)?)?;
            }
            client.activate(app.clone());
            client.wait_for_native_control_auth(generation).await?;
            return on_main(&app, move |app| {
                let owner = app.state::<GatewayWindows>();
                let view = app.get_webview(&source.label).ok_or(STALE)?;
                let url = view.url().map_err(|_| STALE)?;
                let state = owner.routing.lock().map_err(|_| STALE)?;
                authorize_control_auth(&state, &source, &url)?;
                // Routing is UI-thread owned; keep it held until the live RPC owner signs.
                let result = client.native_control_auth(generation, &url, &challenge)?;
                Ok(json!({"id":challenge.id,"result":result}))
            })
            .await;
        }
        #[cfg(target_os = "linux")]
        "forget-microphone" => {
            if message.get("id").is_some() {
                return Err("Microphone access belongs to the current Gateway.".into());
            }
            on_main(&app, move |app| {
                let view = app.get_webview(&label).ok_or(STALE)?;
                let owner = app.state::<GatewayWindows>();
                owner.authorize(&view, &source.nonce)?;
                let url = view.url().map_err(|_| STALE)?;
                let key = owner
                    .microphone_target(app, &label, &source.lifetime, &url)
                    .and_then(|(_, key)| key)
                    .ok_or(STALE)?;
                owner.forget_microphone(app, &key)
            })
            .await?;
        }
        "select" | "reconnect" => {
            let selection = WindowSelection::Current {
                label,
                remember: action == "select",
            };
            select_window(app, target, Some(source), selection).await?;
        }
        "open-window" => {
            select_window(app, target, Some(source), WindowSelection::New).await?;
        }
        "reconnect-cancel" | "open-settings" => {
            let settings = action == "open-settings";
            on_main(&app, move |app| {
                let view = app.get_webview(&label).ok_or(STALE)?;
                let owner = app.state::<GatewayWindows>();
                owner.authorize(&view, &source.nonce)?;
                if settings {
                    open_settings(app)
                } else {
                    owner.cancel_pending(app, &label);
                    Ok(())
                }
            })
            .await?
        }
        "set-primary" => {
            let profile = app.state::<GatewayWindows>().profiles.get(&target)?;
            if profile
                .request
                .token
                .as_deref()
                .is_none_or(|token| token.trim().is_empty())
            {
                return Err("Only a Gateway with a saved token can be made Primary.".into());
            }
            let intent = on_main(&app, move |app| {
                let owner = app.state::<GatewayWindows>();
                let view = app.get_webview(&label).ok_or(STALE)?;
                owner.authorize(&view, &source.nonce)?;
                let mut state = owner.routing.lock().map_err(|_| STALE)?;
                state.explicit_selection();
                Ok(state.begin_promotion(&label, &target, source))
            })
            .await?;
            let guard = PromotionGuard {
                intent: intent.clone(),
                profile_id: profile.id.clone(),
                profile_revision: profile.revision.clone(),
            };
            let result = async {
                if !crate::confirm_gateway_primary(&app, &profile.name).await? {
                    return Ok(());
                }
                let confirmed = guard.clone();
                on_main(&app, move |app| {
                    if confirmed.current(app) {
                        Ok(())
                    } else {
                        Err(STALE.into())
                    }
                })
                .await?;
                app.state::<crate::GatewayOperationQueue>()
                    .execute(crate::GatewayOperation::PromoteProfile {
                        request: profile.request,
                        guard,
                    })
                    .await
                    .map(|_| ())
            }
            .await;
            cancel_intent(&app, &intent);
            result?;
        }
        _ => return Err("Unknown Gateway action.".into()),
    }
    Ok(Value::Null)
}

#[tauri::command]
pub(crate) async fn gateway_profile_request(
    app: AppHandle,
    webview: Webview,
    message: Value,
) -> Result<Value, String> {
    if !app.state::<GatewayWindows>().profile_source(&webview) {
        return Err("Saved Gateways can only be managed from Gateway settings.".into());
    }
    let label = webview.label().to_string();
    let action = message
        .get("action")
        .and_then(Value::as_str)
        .ok_or("Missing saved Gateway action.")?
        .to_string();
    if action == "open" {
        let id = message
            .get("id")
            .and_then(Value::as_str)
            .ok_or("Choose a saved Gateway.")?
            .to_string();
        app.state::<GatewayWindows>().profiles.get(&id)?;
        if label == SETTINGS {
            select_window(app, id, None, WindowSelection::New).await?;
        } else {
            let intent = on_main(&app, move |app| {
                let view = app.get_webview(&label).ok_or(STALE)?;
                let owner = app.state::<GatewayWindows>();
                if !owner.profile_source(&view) {
                    return Err(STALE.into());
                }
                let url = view.url().map_err(|_| STALE)?;
                let mut state = owner.routing.lock().map_err(|_| STALE)?;
                state.explicit_selection();
                let mut intent = state.begin(&label, &id, None).intent.clone();
                intent.source_url = Some(url);
                state.upgrade_selection(&intent, true);
                Ok(intent)
            })
            .await?;
            select_intent(app, intent, false).await?;
        }
        return Ok(Value::Null);
    }
    let (result, reconnects) = on_main(&app, move |app| {
        let view = app.get_webview(&label).ok_or(STALE)?;
        if !app.state::<GatewayWindows>().profile_source(&view) {
            return Err(STALE.into());
        }
        let owner = app.state::<GatewayWindows>();
        #[cfg(any(target_os = "linux", target_os = "windows", target_os = "macos"))]
        if action == "use-bundled-runtime" {
            crate::tray::confirm_runtime_action(app);
            return Ok((Value::Null, Vec::new()));
        }
        if action == "list" {
            #[cfg(any(target_os = "linux", target_os = "windows", target_os = "macos"))]
            let bundled_runtime = {
                let mut enabled = false;
                app.state::<crate::DesktopState>()
                    .with_tray(|tray| enabled = tray.runtime_action_enabled());
                enabled
            };
            #[cfg(not(any(target_os = "linux", target_os = "windows", target_os = "macos")))]
            let bundled_runtime = false;
            let result = json!({"profiles":owner.profiles.list()?,"selectedId":owner.profiles.selected()?,"bundledRuntime":bundled_runtime});
            owner.publish(app);
            return Ok((result, Vec::new()));
        }
        let id = message.get("id").and_then(Value::as_str);
        let mut replacement = None;
        let mut remember_edited = false;
        let result = match action.as_str() {
            "save" => {
                let name = message
                    .get("name")
                    .and_then(Value::as_str)
                    .ok_or("Enter a Gateway name.")?;
                let request: RemoteGatewayRequest = serde_json::from_value(
                    message
                        .get("connection")
                        .cloned()
                        .ok_or("Enter a Gateway connection.")?,
                )
                .map_err(|_| "Invalid Gateway connection.")?;
                let selected_before = owner.profiles.selected()?;
                if let Some(id) = id {
                    let state = owner.routing.lock().map_err(|_| STALE)?;
                    remember_edited = state.remembers_edited_target(id)
                        || (selected_before.as_deref() == Some(id)
                            && state
                                .selection_target
                                .as_deref()
                                .is_none_or(|target| target == id));
                }
                let profile = owner.profiles.save(name, id, request)?;
                if remember_edited {
                    owner.routing.lock().map_err(|_| STALE)?.selection_target =
                        Some(profile.id.clone());
                }
                replacement = Some(profile.id.clone());
                serde_json::to_value(profile)
                    .map_err(|_| "Could not read saved Gateway details.")?
            }
            "remove" => {
                let id = id.ok_or("Choose a saved Gateway.")?;
                owner.profiles.remove(id)?;
                Value::Null
            }
            _ => return Err("Unknown saved Gateway action.".into()),
        };
        let affected = {
            let mut state = owner.routing.lock().map_err(|_| STALE)?;
            state.explicit_selection();
            state.invalidate_profile(id.or(replacement.as_deref()).expect("changed profile"))
        };
        let mut reconnects = Vec::new();
        for label in affected {
            if replacement.is_none() && label != "main" {
                close_window(app, &label);
            } else {
                let target = replacement.as_deref().unwrap_or(PRIMARY);
                let retiring = owner.routing.lock().map_err(|_| STALE)?.begin_profile_edit(
                    &label,
                    target,
                    remember_edited,
                );
                if let Err(error) = open_profile_recovery(app, &retiring, "") {
                    show_error(app, view.label(), &error);
                    continue;
                }
                reconnects.push(
                    owner
                        .routing
                        .lock()
                        .map_err(|_| STALE)?
                        .begin(&label, target, None)
                        .intent
                        .clone(),
                );
            }
        }
        publish_profile_catalog(app, &label, id, replacement.as_deref());
        owner.publish(app);
        Ok((result, reconnects))
    })
    .await?;
    for intent in reconnects {
        schedule_selection(&app, intent);
    }
    Ok(result)
}

fn notice_script(message: &str) -> String {
    let detail = json!({ "message": message });
    format!("window.dispatchEvent(new CustomEvent('openclaw:gateway-notice',{{detail:{detail}}}));")
}

pub(crate) fn show_error(app: &AppHandle, label: &str, error: &str) {
    let owner = app.state::<GatewayWindows>();
    let mut local_notice = true;
    let document = owner.routing.lock().ok().and_then(|mut state| {
        let route = state.windows.get_mut(label)?;
        if let Some(document) = route.document.as_ref().filter(|doc| doc.nonce.is_some()) {
            local_notice = false;
            Some(document.clone())
        } else {
            local_notice = route.document.is_none();
            route.notice = Some(error.to_string());
            None
        }
    });
    let Some(view) = app.get_webview(label) else {
        return;
    };
    let notice = notice_script(error);
    if let Some(doc) = document {
        let _ = view.eval(scoped_script(&doc, &notice));
    } else if local_notice {
        let mut local = app.state::<crate::DesktopState>().inner.local_url.clone();
        local.set_query(None);
        local.set_fragment(None);
        let index = local.to_string();
        local.set_path("/gateways.html");
        let allowed = json!([index, local.as_str()]);
        let _=view.eval(format!("if(window===window.top){{const current=new URL(location.href);current.search='';current.hash='';if({allowed}.includes(current.href)){{{notice}}}}}"));
    }
}

#[cfg(target_os = "linux")]
pub(crate) fn show_microphone_access(app: &AppHandle, parent: Option<&gtk::Window>) {
    let choices = app.state::<GatewayWindows>().profiles.microphone_choices();
    let app = app.clone();
    crate::microphone_linux::show_access(parent, choices, move |key| {
        app.state::<GatewayWindows>().forget_microphone(&app, key)
    });
}

fn fill_menu(app: &AppHandle, menu: &Submenu<tauri::Wry>, snapshot: &Value) -> tauri::Result<()> {
    for item in menu.items()? {
        menu.remove(&item)?;
    }
    if let Some(gateways) = snapshot.get("gateways").and_then(Value::as_array) {
        for (index, gateway) in gateways.iter().enumerate() {
            let (Some(id), Some(name)) = (gateway["id"].as_str(), gateway["name"].as_str()) else {
                continue;
            };
            for (action, name, modifier) in [
                ("focus", name.to_string(), ""),
                ("new", format!("Open {name} in New Window"), "Alt+"),
            ] {
                let accelerator = (index < 9).then(|| format!("CmdOrCtrl+{modifier}{}", index + 1));
                menu.append(&MenuItem::with_id(
                    app,
                    format!("gateway-{action}:{id}"),
                    name,
                    true,
                    accelerator,
                )?)?;
            }
        }
    }
    menu.append(&PredefinedMenuItem::separator(app)?)?;
    menu.append(&MenuItem::with_id(
        app,
        "gateway-manage",
        "Manage Gateways…",
        true,
        None::<&str>,
    )?)?;
    Ok(())
}

pub(crate) fn menu(app: &AppHandle) -> tauri::Result<Submenu<tauri::Wry>> {
    let menu = Submenu::with_id(
        app,
        format!("gateway-menu-{}", uuid::Uuid::new_v4()),
        "Gateways",
        true,
    )?;
    let owner = app.state::<GatewayWindows>();
    fill_menu(app, &menu, &owner.snapshot("main"))?;
    owner
        .menus
        .lock()
        .expect("Gateway menus")
        .push(menu.clone());
    Ok(menu)
}

pub(crate) fn handle_menu(app: &AppHandle, id: &str) -> bool {
    if id == "gateway-manage" {
        if let Err(error) = open_settings(app) {
            show_error(app, "main", &error);
        }
        return true;
    }
    let (target, selection) = if let Some(id) = id.strip_prefix("gateway-focus:") {
        (id, WindowSelection::Reuse)
    } else if let Some(id) = id.strip_prefix("gateway-new:") {
        (id, WindowSelection::New)
    } else {
        return false;
    };
    let app = app.clone();
    let target = target.to_string();
    tauri::async_runtime::spawn(async move {
        if let Err(error) = select_window(app.clone(), target, None, selection).await {
            show_error(&app, "main", &error);
        }
    });
    true
}

pub(crate) fn startup(app: &AppHandle) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let reserved = on_main(&app, |app| {
            let owner = app.state::<GatewayWindows>();
            {
                let mut state = owner.routing.lock().map_err(|_| STALE)?;
                if state.closing || !matches!(state.initial_selection, InitialSelection::Waiting) {
                    return Ok(None);
                }
                if state
                    .windows
                    .get("main")
                    .is_some_and(|route| route.document.is_some())
                {
                    // WKWebView has no URL before its first navigation commits.
                    // Registered documents already own readiness and source identity.
                    return Ok(state.reserve_initial_selection(None));
                }
            }
            let local = app
                .get_webview("main")
                .and_then(|view| view.url().ok())
                .filter(|url| {
                    app.state::<crate::DesktopState>()
                        .main_window_has_local_url(url)
                });
            if local.as_ref().is_some_and(|url| {
                app.state::<crate::DesktopState>()
                    .main_window_has_connection_settings_url(url)
            }) {
                owner
                    .routing
                    .lock()
                    .map_err(|_| STALE)?
                    .explicit_selection();
                return Ok(None);
            }
            let intent = owner
                .routing
                .lock()
                .map_err(|_| STALE)?
                .reserve_initial_selection(local);
            Ok(intent)
        })
        .await;
        let Ok(Some(intent)) = reserved else {
            return;
        };
        let reading_app = app.clone();
        let selected = tauri::async_runtime::spawn_blocking(move || {
            reading_app.state::<GatewayWindows>().profiles.selected()
        })
        .await
        .map_err(|_| "Could not restore the saved Gateway selection.".to_string())
        .and_then(|result| result);
        let completion = intent.clone();
        let resolved = on_main(&app, move |app| {
            let owner = app.state::<GatewayWindows>();
            if !owner.routing.lock().map_err(|_| STALE)?.current(&intent)
                || !source_current(app, &owner, &intent)
            {
                owner
                    .routing
                    .lock()
                    .map_err(|_| STALE)?
                    .finish_initial_selection(&intent);
                reconcile_primary(app, "main")?;
                return Ok(None);
            }
            let target = match selected {
                Ok(selected) => selected,
                Err(error) => {
                    show_error(app, "main", &error);
                    None
                }
            };
            let next = owner
                .routing
                .lock()
                .map_err(|_| STALE)?
                .resolve_initial_selection(&intent, target.as_deref());
            if next.is_none() {
                reconcile_primary(app, "main")?;
            }
            Ok(next)
        })
        .await;
        let (completion, result) = match resolved {
            Ok(Some(intent)) => (
                intent.clone(),
                select_intent(app.clone(), intent, false).await,
            ),
            Ok(None) => return,
            Err(error) => (completion, Err(error)),
        };
        if let Ok(mut state) = app.state::<GatewayWindows>().routing.lock() {
            state.finish_initial_selection(&completion);
        }
        if let Err(error) = result {
            if error != STALE {
                show_error(&app, "main", &error);
            }
        }
    });
}

pub(crate) fn local_page_load(view: Webview, url: &Url, started: bool) {
    let app = view.app_handle();
    let owner = app.state::<GatewayWindows>();
    if owner.routing.lock().is_ok_and(|state| {
        state
            .windows
            .get(view.label())
            .is_some_and(|route| route.document.is_some())
    }) {
        return;
    }
    if view.label() != "main"
        || !{
            app.state::<crate::DesktopState>()
                .main_window_has_local_url(url)
        }
    {
        return;
    }
    if app
        .state::<crate::DesktopState>()
        .main_window_has_connection_settings_url(url)
    {
        if let Ok(mut state) = owner.routing.lock() {
            state.settings_page_load(started);
        }
        return;
    }
    if started {
        if let Ok(mut state) = owner.routing.lock() {
            state.retire_initial_document("main");
            state.cancel("main");
        }
    } else {
        let notice = owner.routing.lock().ok().and_then(|state| {
            state
                .windows
                .get(view.label())
                .and_then(|route| route.notice.clone())
        });
        if let Some(notice) = notice {
            show_error(app, view.label(), &notice);
        }
        startup(app);
    }
}

pub(crate) fn bootstrap_admitted(app: &AppHandle) {
    if let Ok(mut state) = app.state::<GatewayWindows>().routing.lock() {
        state.bootstrap_admitted();
    }
    startup(app);
}

#[cfg(test)]
mod tests {
    use super::*;

    fn document(lifetime: &str) -> Document {
        Document {
            lifetime: lifetime.into(),
            nonce: Some("ready-nonce".into()),
            url: Url::parse("https://gateway.example/team").unwrap(),
            navigation_url: Url::parse("https://gateway.example/team").unwrap(),
            native_auth: false,
            phase: NavigationPhase::Active,
            navigation: 1,
            native_navigation: None,
            queued_url: None,
            completion: None,
            profile_revision: None,
            #[cfg(target_os = "windows")]
            _browser_data: None,
        }
    }

    fn loading_document(lifetime: &str, completion: SelectionCompletion) -> Document {
        Document {
            nonce: None,
            completion: Some(completion),
            ..document(lifetime)
        }
    }

    #[test]
    fn remote_auth_refresh_reads_only_ready_remote_document_destinations() {
        let mut routing = Routing::default();
        for (label, phase) in [
            ("active", NavigationPhase::Active),
            ("preparing", NavigationPhase::Preparing),
            ("failed", NavigationPhase::Failed),
        ] {
            routing.windows.insert(
                label.into(),
                WindowRoute {
                    document: Some(Document {
                        phase,
                        ..document(label)
                    }),
                    ..Default::default()
                },
            );
        }
        routing.windows.insert(
            "loading".into(),
            WindowRoute {
                document: Some(loading_document("loading", SelectionCompletion::Automatic)),
                ..Default::default()
            },
        );
        routing
            .windows
            .insert("empty".into(), WindowRoute::default());
        routing.primary_ownership = Some(GatewayOwnership::Local);
        assert!(routing
            .capture_remote_destinations(|_| panic!("local startup has no remote auth to refresh"))
            .is_err());

        routing.primary_ownership = Some(GatewayOwnership::Remote);
        let destination = Url::parse("https://gateway.example/team/chat/session").unwrap();
        let mut reads = Vec::new();
        routing
            .capture_remote_destinations(|label| {
                reads.push(label.to_string());
                Some(destination.clone())
            })
            .unwrap();
        assert_eq!(reads, ["active"]);
        assert_eq!(
            routing.windows["active"]
                .document
                .as_ref()
                .unwrap()
                .navigation_url,
            destination
        );
        for label in ["preparing", "failed", "loading"] {
            let document = routing.windows[label].document.as_ref().unwrap();
            assert_eq!(document.navigation_url, document.url);
        }
    }

    #[test]
    fn fast_native_hello_installs_accepted_auth_in_the_first_main_document() {
        let url = Url::parse("https://gateway.example/control").unwrap();
        let gateway = Url::parse("wss://gateway.example/control").unwrap();
        for legacy_auth in [
            json!({"token": "accepted-token"}),
            json!({"password": "accepted-password"}),
        ] {
            let mut routing = Routing::default();
            let initial =
                crate::gateway_control_auth::initialization_script(&url, &gateway).unwrap();
            let accepted = crate::gateway_control_auth::initialization_script_with_legacy_auth(
                &url,
                &gateway,
                legacy_auth.clone(),
            )
            .unwrap();
            let (selection, reconnects) = routing.select_primary(
                &url,
                Some(initial),
                Some(accepted.clone()),
                GatewayOwnership::Remote,
            );
            assert!(reconnects.is_empty());
            let mut installed_script = None;
            assert!(selection
                .install(|script| {
                    installed_script = script;
                    Ok(())
                })
                .unwrap());
            // Execute the script handed to the native replacement seam, not the routing cache.
            let runner = r#"
                const window = {addEventListener() {}, __TAURI_INTERNALS__: {invoke() {}}};
                window.top = window;
                new Function('window', 'location', process.argv[1])(window, {origin: 'https://gateway.example', pathname: '/control'});
                const auth = window.__OPENCLAW_NATIVE_CONTROL_AUTH__;
                const expected = JSON.parse(process.argv[2]);
                if (!auth?.nativeConnectAuth) throw new Error('native auth marker lost');
                for (const [field, value] of Object.entries(expected)) {
                    if (auth[field] !== value) throw new Error('accepted credential not installed: ' + field);
                }
                if ('password' in expected && auth.token !== null) throw new Error('cached token not retired');
                if ('token' in expected && 'password' in auth) throw new Error('unexpected password');
            "#;
            let result = std::process::Command::new("node")
                .args([
                    "-e",
                    runner,
                    installed_script.as_deref().unwrap(),
                    &legacy_auth.to_string(),
                ])
                .output()
                .unwrap();
            assert!(
                result.status.success(),
                "{}",
                String::from_utf8_lossy(&result.stderr)
            );
            assert!(
                routing
                    .publish_primary(&url, Some(accepted), GatewayOwnership::Remote, true)
                    .1
                    .is_empty(),
                "the delayed Up callback cannot be relied on to install the same cached script"
            );
        }
    }

    #[test]
    fn primary_publication_does_not_install_over_an_independent_main_selection() {
        let url = document("primary").url;
        for selected in ["saved-profile", "pending-profile"] {
            let mut routing = Routing::default();
            if selected == "saved-profile" {
                routing.windows.insert(
                    "main".into(),
                    WindowRoute {
                        target: selected.into(),
                        ..Default::default()
                    },
                );
            } else {
                routing.begin("main", selected, None);
            }
            let (selection, _) = routing.select_primary(
                &url,
                Some("native-only".into()),
                Some("accepted".into()),
                GatewayOwnership::Remote,
            );
            assert!(!selection
                .install(|_| panic!("independent main must not be replaced"))
                .unwrap());
        }
    }

    #[test]
    fn native_hello_and_rotation_replace_primary_documents_without_touching_saved_profiles() {
        for ready_before_publication in [false, true] {
            let mut state = Routing::default();
            let url = document("initial").url;
            let initial = if ready_before_publication {
                "accepted-token"
            } else {
                "native-only"
            };
            state.publish_primary(&url, Some(initial.into()), GatewayOwnership::Remote, false);
            for (label, target) in [
                ("main", PRIMARY),
                ("aux", PRIMARY),
                ("saved", "independent"),
            ] {
                state.windows.insert(
                    label.into(),
                    WindowRoute {
                        target: target.into(),
                        primary_generation: (target == PRIMARY).then_some(state.primary_generation),
                        document: Some(document(label)),
                        ..Default::default()
                    },
                );
            }
            let saved = state.windows["saved"]
                .document
                .as_ref()
                .unwrap()
                .lifetime
                .clone();
            let first = state
                .publish_primary(
                    &url,
                    Some("accepted-token".into()),
                    GatewayOwnership::Remote,
                    true,
                )
                .1;
            assert_eq!(first.len(), if ready_before_publication { 0 } else { 2 });
            assert_eq!(
                state.primary.as_ref().unwrap().auth_script.as_deref(),
                Some("accepted-token")
            );
            let rotated = state
                .publish_primary(
                    &url,
                    Some("rotated-password".into()),
                    GatewayOwnership::Remote,
                    true,
                )
                .1;
            let labels: HashSet<_> = rotated.iter().map(|intent| intent.label.as_str()).collect();
            assert_eq!(labels, HashSet::from(["main", "aux"]));
            assert!(first.iter().all(|intent| !state.current(intent)));
            for label in ["main", "aux"] {
                assert!(
                    authorize_control_auth(
                        &state,
                        &DocumentAuthority {
                            label: label.into(),
                            lifetime: label.into(),
                            nonce: "ready-nonce".into(),
                        },
                        &url
                    )
                    .is_err(),
                    "old document cannot use authority after credential rotation"
                );
            }
            assert_eq!(
                state.windows["saved"].document.as_ref().unwrap().lifetime,
                saved
            );
            assert!(state.windows["saved"].pending.is_none());
        }
    }

    #[test]
    fn native_credential_refresh_preserves_primary_destinations_only_for_the_same_route() {
        let mut state = Routing::default();
        let base = Url::parse("https://gateway.example/team").unwrap();
        state.publish_primary(
            &base,
            Some("accepted-token".into()),
            GatewayOwnership::Remote,
            false,
        );
        let destinations = [
            (
                "main",
                "https://gateway.example/team/settings/providers?tab=oauth#account",
            ),
            (
                "aux",
                "https://gateway.example/team/chat?session=agent%3Amain%3Akept",
            ),
        ];
        for (label, destination) in destinations {
            state.windows.insert(
                label.into(),
                WindowRoute {
                    primary_generation: Some(state.primary_generation),
                    document: Some(Document {
                        navigation_url: Url::parse(destination).unwrap(),
                        native_auth: true,
                        ..document(label)
                    }),
                    ..Default::default()
                },
            );
        }
        // A fast reconnect can supersede an uninstalled disconnect projection.
        for auth in ["native-only", "rotated-token"] {
            let replacements = state
                .publish_primary(&base, Some(auth.into()), GatewayOwnership::Remote, true)
                .1;
            assert_eq!(replacements.len(), 2);
            for replacement in replacements {
                let expected = Url::parse(
                    destinations
                        .iter()
                        .find(|(label, _)| *label == replacement.label)
                        .unwrap()
                        .1,
                )
                .unwrap();
                assert_eq!(replacement.source_url, Some(expected.clone()));
                assert_eq!(replacement.navigation_url, Some(expected));
                assert!(state.current(&replacement));
            }
        }
        let replacements = state
            .publish_primary(
                &Url::parse("https://gateway.example/other").unwrap(),
                Some("other-owner".into()),
                GatewayOwnership::Remote,
                true,
            )
            .1;
        assert_eq!(replacements.len(), 2);
        assert!(replacements
            .iter()
            .all(|intent| intent.navigation_url.is_none()));
    }

    #[test]
    fn primary_window_reads_cannot_use_cached_auth_without_its_native_owner() {
        let mut state = Routing::default();
        let url = document("primary").url;
        state.publish_primary(
            &url,
            Some("retired-accepted-token".into()),
            GatewayOwnership::Remote,
            false,
        );
        let client = crate::gateway_ws::GatewayClient::new();
        assert!(state.primary_route(Some(&client)).is_err());
        assert!(state.primary_route(None).is_err());
        state.publish_primary(
            &url,
            Some("local-cli-owned-script".into()),
            GatewayOwnership::Local,
            false,
        );
        assert_eq!(
            state.primary_route(None).unwrap().auth_script.as_deref(),
            Some("local-cli-owned-script"),
            "local CLI-owned bootstrap must not depend on the remote native signer"
        );
    }

    #[test]
    fn native_auth_refresh_before_first_load_keeps_the_requested_destination() {
        let mut state = Routing::default();
        let url = document("primary").url;
        state.publish_primary(&url, None, GatewayOwnership::Remote, false);
        state.windows.insert(
            "main".into(),
            WindowRoute {
                primary_generation: Some(state.primary_generation),
                document: Some(Document {
                    navigation_url: Url::parse("about:blank").unwrap(),
                    navigation: 0,
                    native_auth: true,
                    ..loading_document("loading", SelectionCompletion::Automatic)
                }),
                ..Default::default()
            },
        );
        state.publish_primary(
            &url,
            Some("accepted-token".into()),
            GatewayOwnership::Remote,
            true,
        );
        let destination = Url::parse("https://gateway.example/team/chat?session=kept").unwrap();
        let (allowed, replacement) =
            state.admit_document_navigation("main", "loading", &destination);
        assert!(!allowed, "the retired initialization script must not run");
        let replacement = replacement.expect("startup must load with the accepted authentication");
        assert!(state.current(&replacement));
        assert!(
            replacement.source_url.is_none(),
            "an uncommitted native URL cannot fence the startup replacement"
        );
        assert_eq!(replacement.navigation_url, Some(destination));
        let settings = Url::parse("tauri://localhost/index.html?mode=connectionSettings").unwrap();
        assert!(state.document_navigation("main", "loading", &settings));
        assert!(!state.current(&replacement), "newer navigation still wins");
    }

    #[test]
    fn native_auth_refresh_preserves_connection_settings_and_retired_reload_is_blocked() {
        let mut state = Routing::default();
        let url = document("primary").url;
        state.publish_primary(
            &url,
            Some("accepted-token".into()),
            GatewayOwnership::Remote,
            false,
        );
        for label in ["main", "aux"] {
            state.windows.insert(
                label.into(),
                WindowRoute {
                    primary_generation: Some(state.primary_generation),
                    document: Some(Document {
                        native_auth: true,
                        ..document(label)
                    }),
                    ..Default::default()
                },
            );
        }
        let settings = Url::parse("tauri://localhost/index.html?mode=connectionSettings").unwrap();
        assert!(state.document_navigation("main", "main", &settings));
        let reconnects = state
            .publish_primary(
                &url,
                Some("native-only".into()),
                GatewayOwnership::Remote,
                true,
            )
            .1;
        assert_eq!(
            reconnects
                .iter()
                .map(|intent| intent.label.as_str())
                .collect::<Vec<_>>(),
            vec!["aux"],
            "connection settings must keep its document and unsaved input"
        );
        assert!(state.windows["main"].pending.is_none());
        assert_eq!(
            state.windows["main"].document.as_ref().unwrap().lifetime,
            "main"
        );
        assert!(
            !state.document_navigation("aux", "aux", &url),
            "reload cannot replay the retired startup script"
        );
        assert!(
            state.current(&reconnects[0]),
            "blocked reload must not cancel the replacement"
        );
        let destination = Url::parse("https://gateway.example/team/chat?session=kept").unwrap();
        let (allowed, replacement) = state.admit_document_navigation("main", "main", &destination);
        assert!(!allowed);
        let replacement = replacement
            .expect("explicit settings return replaces the retired initialization script");
        assert_eq!(replacement.source_url, Some(settings.clone()));
        assert_eq!(replacement.navigation_url, Some(destination));
        assert!(state.current(&replacement));
        assert!(state.returning_from_editor(&settings));
        assert!(state.document_navigation("main", "main", &settings));
        assert!(!state.returning_from_editor(&settings));
        assert!(
            !state.current(&replacement),
            "a newer settings navigation wins over the deferred return"
        );
        state.begin("aux", "saved-profile", None);
        let (_, replacement) = state.admit_document_navigation("aux", "aux", &url);
        assert!(
            replacement.is_none(),
            "reload cannot overtake an independent saved selection"
        );
        state.primary_ownership = Some(GatewayOwnership::Local);
        assert!(
            state.native_document("aux", "aux", &url),
            "switching Primary must not forget an old installed native script"
        );
        assert!(!state.document_navigation("aux", "aux", &url));
        state.closing = true;
        assert!(state
            .admit_document_navigation("main", "main", &url)
            .1
            .is_none());
    }

    #[test]
    fn native_results_use_their_captured_start_when_new_policy_precedes_native_start() {
        for old_result in [NavigationEvent::Succeeded, NavigationEvent::Failed] {
            let mut state = Routing::default();
            state.selection_sequence = 1;
            state.windows.insert(
                "main".into(),
                WindowRoute {
                    target: "saved-b".into(),
                    document: Some(loading_document(
                        "loading",
                        SelectionCompletion::Explicit(1),
                    )),
                    ..Default::default()
                },
            );
            let url = document("unused").url;
            assert!(state
                .native_document_event("main", "loading", NavigationEvent::Started)
                .is_none());
            assert!(state.document_navigation("main", "loading", &url));
            assert!(state
                .native_document_event("main", "loading", old_result)
                .is_none());
            assert!(!state.can_reuse("main", "saved-b"));
            let doc = state.windows["main"].document.as_ref().unwrap();
            assert!(doc.phase == NavigationPhase::Active);
            assert_eq!(
                doc.completion,
                Some(SelectionCompletion::Explicit(1)),
                "a superseded result cannot consume remembered-selection or focus intent"
            );

            state.native_document_event("main", "loading", NavigationEvent::Started);
            let finished = state
                .native_document_event("main", "loading", NavigationEvent::Succeeded)
                .unwrap();
            let (_, completion, _) = state.complete_document(&finished, &url).unwrap();
            assert!(completion.remembers(1));
            assert!(completion.presents(1));
            assert!(
                state
                    .native_document_event("main", "loading", NavigationEvent::Succeeded)
                    .is_none(),
                "a native completion is consumed once"
            );
        }
    }

    #[test]
    fn bootstrap_and_failed_error_page_events_cannot_authorize_a_dashboard() {
        let mut state = Routing::default();
        let mut doc = loading_document("loading", SelectionCompletion::Automatic);
        doc.phase = NavigationPhase::Preparing;
        state.windows.insert(
            "main".into(),
            WindowRoute {
                document: Some(doc),
                ..Default::default()
            },
        );
        let url = document("unused").url;
        assert!(!state.document_navigation("main", "loading", &url));
        assert!(state
            .native_document_event("main", "loading", NavigationEvent::Started)
            .is_none());
        assert!(state
            .native_document_event("main", "loading", NavigationEvent::Succeeded)
            .is_none());
        state
            .windows
            .get_mut("main")
            .unwrap()
            .document
            .as_mut()
            .unwrap()
            .phase = NavigationPhase::Active;
        state.native_document_event("main", "loading", NavigationEvent::Started);
        let failed = state
            .native_document_event("main", "loading", NavigationEvent::Failed)
            .unwrap();
        assert!(state.failed_document(&failed));
        assert!(!state.document_navigation("main", "loading", &url));
        assert!(state
            .native_document_event("main", "loading", NavigationEvent::Started)
            .is_none());
        assert!(state
            .native_document_event("main", "loading", NavigationEvent::Succeeded)
            .is_none());
        assert!(!state.can_reuse("main", PRIMARY));
    }

    #[test]
    fn failed_navigation_cannot_become_ready_or_remembered_by_a_late_finished_callback() {
        let mut state = Routing::default();
        state.selection_sequence = 1;
        state.windows.insert(
            "main".into(),
            WindowRoute {
                target: "saved-b".into(),
                document: Some(loading_document(
                    "loading",
                    SelectionCompletion::Explicit(1),
                )),
                ..Default::default()
            },
        );
        let url = document("unused").url;
        let finished = state.document_event("main", "loading").unwrap();
        let failed = state.document_failed("main", "loading").unwrap();
        assert!(state.complete_document(&finished, &url).is_none());
        assert!(!state.can_reuse("main", "saved-b"));
        assert!(state.document_failed("main", "loading").is_none());
        let (recovery, present) = state.begin_document_recovery(&failed).unwrap();
        assert!(
            present,
            "the current explicit choice must present its recovery"
        );
        state
            .enter_profile_recovery(&recovery, Some("saved-b"))
            .unwrap();
        let retry = state.begin("main", "saved-b", None).intent.clone();
        let completion = state.selection_completion(&retry);
        assert!(completion.remembers(state.selection_sequence));
        assert!(
            !completion.presents(state.selection_sequence),
            "an automatic retry must not steal focus"
        );
    }

    #[test]
    fn queued_failure_and_finished_callbacks_cannot_replace_a_new_document_or_navigation() {
        for change in ["navigation", "document", "window", "close"] {
            let mut state = Routing::default();
            state.windows.insert(
                "main".into(),
                WindowRoute {
                    target: "saved-b".into(),
                    document: Some(loading_document("old", SelectionCompletion::Automatic)),
                    ..Default::default()
                },
            );
            let old = if change == "navigation" {
                state.document_event("main", "old").unwrap()
            } else {
                state.document_failed("main", "old").unwrap()
            };
            let url = document("unused").url;
            match change {
                "navigation" => {
                    assert!(state.document_navigation("main", "old", &url));
                }
                "document" => {
                    state.windows.get_mut("main").unwrap().document = Some(document("new"));
                }
                "window" => {
                    state.windows.insert(
                        "main".into(),
                        WindowRoute {
                            document: Some(document("old")),
                            ..Default::default()
                        },
                    );
                }
                "close" => {
                    state.windows.remove("main");
                }
                _ => unreachable!(),
            }
            assert!(
                state.begin_document_recovery(&old).is_none(),
                "{change} must fence queued recovery"
            );
            assert!(
                state.complete_document(&old, &url).is_none(),
                "{change} must fence queued success"
            );
        }
    }

    #[test]
    fn failed_document_yields_to_a_new_selection_but_recovers_if_that_selection_is_cancelled() {
        let mut state = Routing::default();
        state.selection_sequence = 1;
        state.windows.insert(
            "main".into(),
            WindowRoute {
                target: "saved-b".into(),
                document: Some(loading_document("failed", SelectionCompletion::Explicit(1))),
                ..Default::default()
            },
        );
        let failed = state.document_failed("main", "failed").unwrap();
        let newer = state.begin("main", "saved-c", None).intent.clone();
        state.upgrade_selection(&newer, true);
        assert!(state.begin_document_recovery(&failed).is_none());
        assert!(state.current(&newer));
        state.cancel_intent(&newer);
        let (recovery, present) = state.begin_document_recovery(&failed).unwrap();
        assert_eq!(recovery.target, "saved-b");
        assert!(!present);
        assert!(!state
            .selection_completion(&recovery)
            .remembers(state.selection_sequence));
    }

    #[test]
    fn explicitly_rejoining_a_loading_window_supersedes_newer_choices_only_when_requested() {
        for rejoin in [false, true] {
            let mut state = Routing::default();
            state.windows.insert(
                "gateway-b".into(),
                WindowRoute {
                    target: "saved-b".into(),
                    document: Some(loading_document("b", SelectionCompletion::Automatic)),
                    ..Default::default()
                },
            );
            assert_eq!(
                state.admit_selection("gateway-b", "saved-b", true, true),
                SelectionDisposition::Pending
            );
            let other = state.begin("gateway-c", "saved-c", None).intent.clone();
            state.upgrade_selection(&other, true);
            let newer_sequence = state.selection_sequence;
            assert_eq!(
                state.admit_selection("gateway-b", "saved-b", true, rejoin),
                SelectionDisposition::Pending
            );
            assert_eq!(state.selection_sequence > newer_sequence, rejoin);
            assert!(
                !state.can_reuse("gateway-b", "saved-b"),
                "joining must wait for a successful document"
            );
            let event = state.document_event("gateway-b", "b").unwrap();
            let (_, completion, _) = state
                .complete_document(&event, &document("unused").url)
                .unwrap();
            assert_eq!(completion.remembers(state.selection_sequence), rejoin);
            assert_eq!(completion.presents(state.selection_sequence), rejoin);
            assert_eq!(
                state
                    .selection_completion(&other)
                    .remembers(state.selection_sequence),
                !rejoin
            );
        }
    }

    #[test]
    fn edited_selection_survives_repeated_failure_recovery_until_a_new_explicit_choice() {
        let mut state = Routing::default();
        state.selection_sequence = 7;
        for target in ["saved-b", "saved-c"] {
            state.selection_target = Some(target.into());
            let edited = state.begin_profile_edit("main", target, true);
            state.enter_profile_recovery(&edited, Some(target)).unwrap();
            let retry = state.begin("main", target, None).intent.clone();
            let completion = state.selection_completion(&retry);
            assert!(completion.remembers(7));
            assert!(!completion.presents(7));
            // Begin from the document installed by a successful native builder.
            let route = state.windows.get_mut("main").unwrap();
            route.pending = None;
            route.recovery = None;
            route.document = Some(loading_document(target, completion));
            let failed = state.document_failed("main", target).unwrap();
            let (recovery, present) = state.begin_document_recovery(&failed).unwrap();
            assert!(!present);
            state
                .enter_profile_recovery(&recovery, Some(target))
                .unwrap();
            assert!(state.remembers_edited_target(target));
        }
        let newer = state.begin("gateway-other", "saved-d", None).intent.clone();
        state.upgrade_selection(&newer, true);
        assert!(!state.remembers_edited_target("saved-c"));
        let retry = state.begin("main", "saved-c", None).intent.clone();
        assert!(!state
            .selection_completion(&retry)
            .remembers(state.selection_sequence));
    }

    #[test]
    fn selection_is_latest_wins_and_window_scoped() {
        let mut state = Routing::default();
        state.windows.insert(
            "main".into(),
            WindowRoute {
                target: PRIMARY.into(),
                document: Some(document("first")),
                ..Default::default()
            },
        );
        let first = state
            .begin(
                "main",
                "alpha",
                Some(DocumentAuthority {
                    label: "main".into(),
                    lifetime: "first".into(),
                    nonce: "ready-nonce".into(),
                }),
            )
            .intent
            .clone();
        let other = state.begin("gateway-other", "gamma", None).intent.clone();
        let last = state
            .begin(
                "main",
                "beta",
                Some(DocumentAuthority {
                    label: "main".into(),
                    lifetime: "first".into(),
                    nonce: "ready-nonce".into(),
                }),
            )
            .intent
            .clone();
        assert!(!state.current(&first));
        assert!(state.current(&last));
        assert!(state.current(&other));
        assert_eq!(
            state.windows["main"].target, PRIMARY,
            "preparation must not change the selected or Primary route"
        );
        state.cancel("main");
        assert!(!state.current(&last));
        assert!(state.current(&other));
    }

    #[test]
    fn document_navigation_replacement_close_and_profile_removal_revoke_pending_work() {
        for change in ["navigate", "replace", "close", "remove"] {
            let mut state = Routing::default();
            state.windows.insert(
                "main".into(),
                WindowRoute {
                    target: "alpha".into(),
                    document: Some(document("first")),
                    ..Default::default()
                },
            );
            let pending = state
                .begin(
                    "main",
                    "alpha",
                    Some(DocumentAuthority {
                        label: "main".into(),
                        lifetime: "first".into(),
                        nonce: "ready-nonce".into(),
                    }),
                )
                .intent
                .clone();
            match change {
                "navigate" => {
                    state
                        .windows
                        .get_mut("main")
                        .unwrap()
                        .document
                        .as_mut()
                        .unwrap()
                        .nonce = None
                }
                "replace" => {
                    state.windows.get_mut("main").unwrap().document = Some(document("second"))
                }
                "close" => {
                    state.windows.remove("main");
                }
                "remove" => {
                    assert_eq!(state.invalidate_profile("alpha"), ["main"]);
                }
                _ => unreachable!(),
            }
            assert!(
                !state.current(&pending),
                "{change} must retire prepared credentials and SSH tunnels"
            );
        }
    }

    #[test]
    fn dashboard_authority_stays_inside_its_origin_and_path() {
        for base in [
            "https://gateway.example/team",
            "https://gateway.example/team/",
        ] {
            let expected = Url::parse(base).unwrap();
            for (url, allowed) in [
                ("https://gateway.example/team", true),
                ("https://gateway.example/team/chat/main", true),
                ("https://gateway.example/teamwork", false),
                ("https://gateway.example/", false),
                ("https://gateway.example:444/team", false),
                ("https://other.example/team", false),
                ("http://gateway.example/team", false),
                ("https://user@gateway.example/team", false),
            ] {
                assert_eq!(
                    matches_route(&Url::parse(url).unwrap(), &expected),
                    allowed,
                    "{base}: {url}"
                );
            }
        }
        assert!(local_settings_url(
            &Url::parse("tauri://localhost/gateways.html").unwrap()
        ));
        assert!(!local_settings_url(
            &Url::parse("https://gateway.example/gateways.html").unwrap()
        ));
    }

    #[test]
    fn new_window_preparation_loses_authority_when_its_source_document_closes() {
        let mut state = Routing::default();
        state.windows.insert(
            "main".into(),
            WindowRoute {
                target: PRIMARY.into(),
                document: Some(document("first")),
                ..Default::default()
            },
        );
        let source = DocumentAuthority {
            label: "main".into(),
            lifetime: "first".into(),
            nonce: "ready-nonce".into(),
        };
        let requested = state
            .begin("gateway-new", "saved", Some(source))
            .intent
            .clone();
        let independent = state.begin("gateway-menu", "saved", None).intent.clone();
        assert!(state.current(&requested));
        state.windows.remove("main");
        assert!(
            !state.current(&requested),
            "a delayed open must not outlive its authorizing document"
        );
        assert!(
            state.current(&independent),
            "a native menu open owns its own lifetime"
        );
        state.closing = true;
        assert!(
            !state.current(&independent),
            "application shutdown also retires menu preparations"
        );
    }

    #[test]
    fn primary_refresh_cannot_take_over_a_pending_saved_selection() {
        let mut state = Routing::default();
        assert!(state.follows_primary());
        state.windows.insert(
            "main".into(),
            WindowRoute {
                target: PRIMARY.into(),
                document: Some(document("first")),
                ..Default::default()
            },
        );
        let selection = state.begin("main", "saved", None).intent.clone();
        assert!(!state.follows_primary());
        let unrelated = state.begin("gateway-other", "other", None).intent.clone();
        assert!(state.invalidate_profile("saved").is_empty());
        assert!(!state.current(&selection));
        assert!(state.current(&unrelated));
        assert!(
            state.follows_primary(),
            "cancellation leaves the displayed Primary route in place"
        );
    }

    #[test]
    fn queued_promotion_requires_the_confirmed_profile_revision_and_live_window_intent() {
        let mut state = Routing::default();
        state.windows.insert(
            "main".into(),
            WindowRoute {
                target: PRIMARY.into(),
                document: Some(document("confirmed")),
                ..Default::default()
            },
        );
        let profile = SavedGateway {
            id: "saved".into(),
            revision: "first-revision".into(),
            name: "Studio".into(),
            request: RemoteGatewayRequest {
                transport: "direct".into(),
                url: Some("https://gateway.example".into()),
                token: Some("fixture-token".into()),
                password: None,
                ssh_target: None,
                remote_port: None,
                tls_fingerprint: None,
            },
            browser_storage: None,
        };
        let intent = state
            .begin(
                "main",
                &profile.id,
                Some(DocumentAuthority {
                    label: "main".into(),
                    lifetime: "confirmed".into(),
                    nonce: "ready-nonce".into(),
                }),
            )
            .intent
            .clone();
        let guard = PromotionGuard {
            intent,
            profile_id: profile.id.clone(),
            profile_revision: profile.revision.clone(),
        };
        let queued = guard.clone();
        assert!(queued.matches(&state, &profile));
        let mut edited = profile.clone();
        edited.revision = "replacement-revision".into();
        assert!(
            !queued.matches(&state, &edited),
            "credential edits retire queued promotion"
        );
        edited = profile.clone();
        edited.id = "replacement-endpoint".into();
        assert!(
            !queued.matches(&state, &edited),
            "a replacement endpoint cannot inherit confirmation"
        );
        state.begin("main", "another-gateway", None);
        assert!(
            !queued.matches(&state, &profile),
            "a later window selection retires confirmation"
        );
    }

    fn starting_primary() -> Routing {
        let mut state = Routing {
            primary: Some(Route {
                url: Url::parse("http://127.0.0.1:18789").unwrap(),
                auth_script: None,
            }),
            ..Default::default()
        };
        let mut loading = document("first");
        loading.nonce = None;
        state.windows.insert(
            "main".into(),
            WindowRoute {
                target: PRIMARY.into(),
                document: Some(loading),
                ..Default::default()
            },
        );
        state.bootstrap_admitted();
        state
    }

    #[test]
    fn initial_selection_waits_for_current_primary_document_and_runs_once() {
        let mut state = starting_primary();
        assert!(
            state.reserve_initial_selection(None).is_none(),
            "early bootstrap must not consume restoration"
        );
        state.windows.get_mut("main").unwrap().document = Some(document("ready"));
        let lookup = state
            .reserve_initial_selection(None)
            .expect("ready Primary reserves restoration");
        assert!(
            state.reserve_initial_selection(None).is_none(),
            "duplicate ready callbacks cannot reserve twice"
        );
        let selection = state
            .resolve_initial_selection(&lookup, Some("saved"))
            .unwrap();
        assert!(!state.current(&lookup));
        assert!(state.current(&selection));
        state.finish_initial_selection(&selection);
        state.windows.get_mut("main").unwrap().document = Some(document("primary-reconnect"));
        assert!(
            state.reserve_initial_selection(None).is_none(),
            "Primary reconnect must not reapply the last auxiliary selection"
        );
        assert_eq!(state.windows["main"].target, PRIMARY);
    }

    #[test]
    fn saved_selection_can_restore_while_primary_is_unavailable() {
        let mut state = starting_primary();
        state.primary = None;
        state.windows.get_mut("main").unwrap().document = Some(document("ready"));
        assert!(
            state.reserve_initial_selection(None).is_some(),
            "saved selection must not depend on Primary connecting successfully"
        );
    }

    #[test]
    fn explicit_selection_retires_initial_restoration_before_and_after_vault_resolution() {
        for resolved in [false, true] {
            let mut state = starting_primary();
            state.windows.get_mut("main").unwrap().document = Some(document("ready"));
            let mut startup = state.reserve_initial_selection(None).unwrap();
            if resolved {
                startup = state
                    .resolve_initial_selection(&startup, Some("remembered"))
                    .unwrap();
            }
            state.explicit_selection();
            let chosen = state
                .begin("gateway-other", "explicit", None)
                .intent
                .clone();
            assert!(
                !state.current(&startup),
                "late startup work cannot overwrite an explicit auxiliary choice"
            );
            assert!(state
                .resolve_initial_selection(&startup, Some("remembered"))
                .is_none());
            state.finish_initial_selection(&startup);
            assert!(
                state.current(&chosen),
                "startup cleanup must preserve newer work"
            );
            assert!(state.reserve_initial_selection(None).is_none());
        }
        let mut state = starting_primary();
        state.explicit_selection();
        state.windows.get_mut("main").unwrap().document = Some(document("ready"));
        assert!(
            state.reserve_initial_selection(None).is_none(),
            "a pre-ready user choice also owns startup"
        );
    }

    #[test]
    fn absent_initial_selection_leaves_primary_and_does_not_retry_on_reconnect() {
        let mut state = starting_primary();
        state.windows.get_mut("main").unwrap().document = Some(document("ready"));
        let initial = state.reserve_initial_selection(None).unwrap();
        assert!(state.resolve_initial_selection(&initial, None).is_none());
        assert_eq!(state.windows["main"].target, PRIMARY);
        assert!(state.follows_primary());
        state.windows.get_mut("main").unwrap().document = Some(document("reconnected"));
        assert!(state.reserve_initial_selection(None).is_none());
    }

    #[test]
    fn primary_kind_uses_connection_ownership_instead_of_loopback_address() {
        let mut state = starting_primary();
        state.primary_ownership = Some(GatewayOwnership::Remote);
        assert_eq!(state.primary_kind(), "remote");
        state.primary_ownership = Some(GatewayOwnership::Local);
        assert_eq!(state.primary_kind(), "local");
    }

    #[test]
    fn primary_capability_uses_a_primary_window_and_replaces_only_stale_primary_documents() {
        let mut state = starting_primary();
        state.primary_generation = 4;
        state.windows.get_mut("main").unwrap().target = "saved-studio".into();
        assert!(
            state.primary_window().is_none(),
            "a saved dashboard must never receive Primary session navigation"
        );
        state.windows.insert(
            "gateway-primary".into(),
            WindowRoute {
                target: PRIMARY.into(),
                primary_generation: Some(4),
                document: Some(document("primary")),
                ..Default::default()
            },
        );
        assert_eq!(
            state.primary_window(),
            Some(("gateway-primary".into(), false)),
            "opening Primary again must preserve its current document"
        );
        state.primary_generation = 5;
        assert_eq!(
            state.primary_window(),
            Some(("gateway-primary".into(), true)),
            "a changed Primary route must replace old authentication before navigation"
        );
        assert_eq!(state.windows["main"].target, "saved-studio");
    }

    #[test]
    fn settings_return_restores_the_window_target_and_yields_to_later_selection() {
        let mut state = starting_primary();
        state.windows.get_mut("main").unwrap().target = "saved-studio".into();
        let local = Url::parse("tauri://localhost/index.html?mode=connectionSettings").unwrap();
        let restore = state.reserve_saved_restore(local.clone()).unwrap();
        assert_eq!(restore.target, "saved-studio");
        assert_eq!(restore.source_url.as_ref(), Some(&local));
        assert!(state.returning_from_editor(&local));
        assert!(!state.returning_from_editor(
            &Url::parse("tauri://localhost/index.html?mode=remoteError").unwrap()
        ));
        assert!(state.current(&restore));
        state.begin("main", "new-choice", None);
        assert!(!state.returning_from_editor(&local));
        assert!(
            !state.current(&restore),
            "settings completion cannot override a newer window selection"
        );
        state.windows.get_mut("main").unwrap().target = PRIMARY.into();
        assert!(state
            .reserve_saved_restore(
                Url::parse("tauri://localhost/index.html?mode=connectionSettings").unwrap()
            )
            .is_none());
    }

    #[test]
    fn private_browser_directories_are_unique_and_retire_only_after_the_document_lease() {
        let parent = std::env::temp_dir().join(format!(
            "openclaw-browser-storage-test-{}",
            uuid::Uuid::new_v4()
        ));
        let cleanup = Arc::new(BrowserDataCleanup::default());
        let first = TemporaryBrowserData::create(&parent, Arc::clone(&cleanup)).unwrap();
        let second = TemporaryBrowserData::create(&parent, Arc::clone(&cleanup)).unwrap();
        assert_ne!(
            first.path, second.path,
            "separate WebView2 environments require separate directories"
        );
        let first_path = first.path.clone();
        let second_path = second.path.clone();
        std::fs::write(first.path.join("Cookies"), "first-profile").unwrap();
        std::fs::write(second.path.join("Cookies"), "second-profile").unwrap();
        std::fs::write(parent.join("unrelated"), "keep").unwrap();
        let native_callback = Arc::clone(&first);
        drop(first);
        assert!(
            first_path.exists(),
            "replacing the route alone must not remove a live WebView's storage"
        );
        drop(native_callback);
        drop(second);
        cleanup.wait();
        assert!(!first_path.exists());
        assert!(!second_path.exists());
        assert_eq!(
            std::fs::read_to_string(parent.join("unrelated")).unwrap(),
            "keep"
        );
        std::fs::remove_dir_all(parent).unwrap();
    }

    #[test]
    fn windows_browser_isolation_excludes_only_the_primary_main_document() {
        assert!(!isolated_browser_document("main", PRIMARY));
        assert!(isolated_browser_document("main", "saved-profile"));
        assert!(isolated_browser_document("gateway-secondary", PRIMARY));
        assert!(isolated_browser_document(
            "gateway-secondary",
            "saved-profile"
        ));
    }

    #[test]
    fn failed_switch_and_native_reselection_require_the_latest_primary_document() {
        let mut state = starting_primary();
        state.windows.get_mut("main").unwrap().document = Some(document("ready"));
        state.windows.get_mut("main").unwrap().primary_generation = Some(0);
        assert!(state.can_reuse("main", PRIMARY));
        state.begin("main", "slow-saved", None);
        state.primary_generation = 1;
        assert!(
            !state.needs_primary_refresh("main"),
            "in-flight user selection owns the shell"
        );
        state.cancel("main");
        assert!(
            state.needs_primary_refresh("main"),
            "failed or cancelled selection must apply deferred Primary refresh"
        );
        assert!(
            !state.can_reuse("main", PRIMARY),
            "native focus and no-op select cannot keep stale credentials"
        );
        state.windows.get_mut("main").unwrap().primary_generation = Some(1);
        assert!(!state.needs_primary_refresh("main"));
        assert!(state.can_reuse("main", PRIMARY));
    }

    #[test]
    fn failed_profile_edit_retires_old_principal_into_managed_local_recovery() {
        let mut state = starting_primary();
        state.windows.get_mut("main").unwrap().target = "saved".into();
        state.windows.get_mut("main").unwrap().document = Some(document("original"));
        let original = DocumentAuthority {
            label: "main".into(),
            lifetime: "original".into(),
            nonce: "ready-nonce".into(),
        };
        state.invalidate_profile("saved");
        let edited = state.begin("main", "saved", None).intent.clone();
        assert!(state.current(&edited));
        assert!(!state.source_current(&original));
        state
            .enter_profile_recovery(&edited, Some("saved"))
            .unwrap();
        assert_eq!(state.windows["main"].target, "saved");
        assert!(state.windows["main"].recovery.is_some());
        assert!(
            state.windows["main"].document.is_none(),
            "retired authentication must leave the shell"
        );
        assert!(!state.current(&edited));
        assert!(
            !state.follows_primary(),
            "Primary updates must preserve the profile recovery editor"
        );
        let retry = state.begin("main", "saved", None).intent.clone();
        assert!(state.current(&retry));
    }

    #[test]
    fn endpoint_edit_recovery_binds_the_current_intent_instead_of_the_old_direct_profile() {
        let mut state = starting_primary();
        state.windows.get_mut("main").unwrap().target = "manual-direct-studio".into();
        state.windows.get_mut("main").unwrap().document = Some(document("direct-principal"));
        state.invalidate_profile("manual-direct-studio");
        let ssh_edit = state
            .begin("main", "manual-ssh-studio", None)
            .intent
            .clone();
        state
            .enter_profile_recovery(&ssh_edit, Some("manual-ssh-studio"))
            .unwrap();
        assert_eq!(state.windows["main"].target, "manual-ssh-studio");
        assert!(state.windows["main"].document.is_none());
        assert!(state.windows["main"].recovery.is_some());
        assert!(!state.current(&ssh_edit));
        assert!(state
            .enter_profile_recovery(&ssh_edit, Some("manual-direct-studio"))
            .is_err());
    }

    #[test]
    fn missing_or_deleted_edit_targets_cannot_regain_remote_authority() {
        let mut state = starting_primary();
        state.windows.get_mut("main").unwrap().target = "removed-profile".into();
        state.windows.get_mut("main").unwrap().document = Some(document("old-principal"));
        state.invalidate_profile("removed-profile");
        let pending = state.begin("main", "removed-profile", None).intent.clone();
        state.invalidate_profile("removed-profile");
        assert!(
            state
                .enter_profile_recovery(&pending, Some("removed-profile"))
                .is_err(),
            "deletion retires pending recovery too"
        );
        let fallback = state.begin("main", PRIMARY, None).intent.clone();
        state.enter_profile_recovery(&fallback, None).unwrap();
        assert_eq!(state.windows["main"].target, PRIMARY);
        assert!(state.windows["main"].document.is_none());
        assert!(state.windows["main"].recovery.is_some());
        assert!(
            !state.follows_primary(),
            "the generic local editor remains available until another explicit choice"
        );
    }

    #[test]
    fn first_run_page_restores_saved_selection_without_primary_configuration() {
        let mut state = Routing::default();
        state.bootstrap_admitted();
        let local = Url::parse("tauri://localhost/index.html?mode=missingCli").unwrap();
        let lookup = state
            .reserve_initial_selection(Some(local.clone()))
            .unwrap();
        let selected = state
            .resolve_initial_selection(&lookup, Some("saved-studio"))
            .unwrap();
        assert_eq!(selected.source_url, Some(local));
        assert_eq!(selected.target, "saved-studio");
        assert!(state.current(&selected));
        state.explicit_selection();
        assert!(!state.current(&selected));
    }

    #[test]
    fn synchronous_edit_retirement_survives_replacement_cancellation() {
        let mut state = starting_primary();
        state.windows.get_mut("main").unwrap().target = "direct-profile".into();
        state.windows.get_mut("main").unwrap().document = Some(document("old-authentication"));
        state.invalidate_profile("direct-profile");
        let edit = state.begin("main", "ssh-profile", None).intent.clone();
        state
            .enter_profile_recovery(&edit, Some("ssh-profile"))
            .unwrap();
        assert!(
            state.windows["main"].document.is_none(),
            "save retires the old principal before SSH preparation"
        );
        let slow = state.begin("main", "ssh-profile", None).intent.clone();
        state.cancel("main");
        assert!(!state.current(&slow));
        assert!(state.windows["main"].recovery.is_some());
        assert!(state.windows["main"].document.is_none());
        assert_eq!(state.windows["main"].target, "ssh-profile");
    }

    #[test]
    fn local_startup_without_saved_selection_reconciles_a_primary_that_became_ready() {
        let mut state = Routing::default();
        state.bootstrap_admitted();
        let initial = state
            .reserve_initial_selection(Some(Url::parse("tauri://localhost/index.html").unwrap()))
            .unwrap();
        state.primary = starting_primary().primary;
        state.primary_generation = 1;
        assert!(!state.needs_primary_refresh("main"));
        state.resolve_initial_selection(&initial, None);
        assert_eq!(state.windows["main"].target, PRIMARY);
        assert!(state.windows["main"].document.is_none());
        assert!(
            state.needs_primary_refresh("main"),
            "ready Primary must leave the local setup page after empty or failed lookup"
        );
    }

    #[test]
    fn explicit_primary_selection_rebuilds_its_recovery_editor() {
        let mut state = starting_primary();
        let removed = state.begin("main", PRIMARY, None).intent.clone();
        state.enter_profile_recovery(&removed, None).unwrap();
        assert!(
            !state.needs_primary_refresh("main"),
            "background Primary updates keep recovery usable"
        );
        assert_eq!(
            state.admit_selection("main", PRIMARY, false, true),
            SelectionDisposition::Replace
        );
    }

    #[test]
    fn selection_admission_cancels_a_different_target_but_joins_the_same_pending_target() {
        let mut state = starting_primary();
        state.windows.get_mut("main").unwrap().document = Some(document("ready-primary"));
        state.windows.get_mut("main").unwrap().primary_generation = Some(state.primary_generation);
        let pending = state.begin("main", "saved-b", None).intent.clone();
        assert_eq!(
            state.admit_selection("main", PRIMARY, false, true),
            SelectionDisposition::Reuse
        );
        assert!(
            !state.current(&pending),
            "focusing visible A must retire pending B"
        );
        let same = state.begin("main", "saved-b", None).intent.clone();
        assert_eq!(
            state.admit_selection("main", "saved-b", false, true),
            SelectionDisposition::Pending
        );
        assert!(
            state.current(&same),
            "joining pending B must neither cancel it nor count as a completed selection"
        );
        assert_eq!(state.windows["main"].target, PRIMARY);
    }

    #[test]
    fn local_restore_waits_for_bootstrap_admission_and_retries_after_automatic_failure_navigation()
    {
        let local = Url::parse("tauri://localhost/index.html").unwrap();
        let failure = Url::parse("tauri://localhost/index.html?mode=remoteError").unwrap();
        let mut state = Routing::default();
        assert!(
            state
                .reserve_initial_selection(Some(local.clone()))
                .is_none(),
            "local load must not replace the page before bootstrap is admitted"
        );
        state.bootstrap_admitted();
        let lookup = state.reserve_initial_selection(Some(local)).unwrap();
        state.retire_initial_document("main");
        state.cancel("main");
        let retry = state.reserve_initial_selection(Some(failure)).unwrap();
        state.finish_initial_selection(&lookup);
        assert!(!state.current(&lookup));
        assert!(
            state.current(&retry),
            "late first reply cannot finish the rearmed attempt"
        );
        let selected = state
            .resolve_initial_selection(&retry, Some("saved-b"))
            .unwrap();
        assert!(state.current(&selected));
    }

    #[test]
    fn recreated_local_main_cannot_inherit_an_old_restore_ticket_even_at_the_same_url() {
        let local = Url::parse("tauri://localhost/index.html?mode=remoteError").unwrap();
        let mut state = Routing::default();
        state.bootstrap_admitted();
        let old = state
            .reserve_initial_selection(Some(local.clone()))
            .unwrap();
        state.retire_initial_document("main");
        state.windows.remove("main");
        let replacement = state.reserve_initial_selection(Some(local)).unwrap();
        assert_eq!(
            old.generation, replacement.generation,
            "the same label can restart its local generation"
        );
        assert_ne!(old.window_lifetime, replacement.window_lifetime);
        state.finish_initial_selection(&old);
        assert!(!state.current(&old));
        assert!(state.current(&replacement));
    }

    #[test]
    fn explicit_settings_selection_and_close_remain_terminal_across_bootstrap_and_loads() {
        for admitted in [false, true] {
            let mut state = Routing::default();
            if admitted {
                state.bootstrap_admitted();
                state
                    .reserve_initial_selection(Some(
                        Url::parse("tauri://localhost/index.html").unwrap(),
                    ))
                    .unwrap();
            }
            state.explicit_selection();
            state.cancel("main");
            state.bootstrap_admitted();
            state.retire_initial_document("main");
            assert!(state
                .reserve_initial_selection(Some(
                    Url::parse("tauri://localhost/index.html?mode=connectionSettings").unwrap()
                ))
                .is_none());
        }
    }

    #[test]
    fn primary_settings_suspension_keeps_selected_gateway_and_retires_its_document() {
        let mut state = starting_primary();
        state.windows.get_mut("main").unwrap().target = "saved-b".into();
        state.windows.get_mut("main").unwrap().document = Some(document("saved-b-document"));
        let old = state.begin("main", "saved-c", None).intent.clone();
        state.suspend_document("main");
        assert_eq!(state.windows["main"].target, "saved-b");
        assert!(state.windows["main"].document.is_none());
        assert!(!state.current(&old));
        assert!(!state.follows_primary());
        let local = Url::parse("tauri://localhost/index.html?mode=connectionSettings").unwrap();
        let restore = state.reserve_saved_restore(local).unwrap();
        assert_eq!(restore.target, "saved-b");
        assert!(state.current(&restore));
    }

    #[test]
    fn settings_finished_does_not_cancel_an_already_requested_return_to_saved_gateway() {
        let mut state = starting_primary();
        state.windows.get_mut("main").unwrap().target = "saved-b".into();
        state.suspend_document("main");
        let restore = state
            .reserve_saved_restore(
                Url::parse("tauri://localhost/index.html?mode=connectionSettings").unwrap(),
            )
            .unwrap();
        state.settings_page_load(false);
        assert!(
            state.current(&restore),
            "a late Finished callback must not cancel the return requested by the settings page"
        );
        state.settings_page_load(true);
        assert!(
            !state.current(&restore),
            "a genuinely new settings navigation retires the old return"
        );
    }

    #[test]
    fn primary_reuse_excludes_an_uncommitted_auxiliary_opening_a_different_gateway() {
        let mut state = starting_primary();
        state.windows.get_mut("main").unwrap().target = "saved-main".into();
        let independent = state
            .begin("gateway-pending-ssh", "saved-ssh", None)
            .intent
            .clone();
        assert!(state.primary_window().is_none());
        assert!(state.window_for_target(PRIMARY).is_none());
        assert!(state.current(&independent));
        state.windows.get_mut("main").unwrap().target = PRIMARY.into();
        state.windows.get_mut("main").unwrap().primary_generation = Some(state.primary_generation);
        state.windows.get_mut("main").unwrap().document = Some(document("committed-primary"));
        let main_switch = state.begin("main", "another-saved", None).intent.clone();
        assert_eq!(state.primary_window(), Some(("main".into(), false)));
        assert_eq!(
            state.admit_selection("main", PRIMARY, false, true),
            SelectionDisposition::Reuse
        );
        assert!(!state.current(&main_switch));
        assert!(
            state.current(&independent),
            "focusing committed Primary must not cancel the independent SSH window"
        );
    }

    #[test]
    fn joining_automatic_reconnect_upgrades_only_its_successful_completion() {
        let mut state = starting_primary();
        state.windows.get_mut("main").unwrap().target = "saved-b".into();
        let automatic = state.begin("main", "saved-b", None).intent.clone();
        assert!(!matches!(
            state.selection_completion(&automatic),
            SelectionCompletion::Explicit(_)
        ));
        assert_eq!(
            state.admit_selection("main", "saved-b", true, true),
            SelectionDisposition::Pending
        );
        assert!(state.current(&automatic));
        assert!(
            matches!(
                state.selection_completion(&automatic),
                SelectionCompletion::Explicit(_)
            ),
            "menu join must preserve focus and remembered-selection intent"
        );
        state.upgrade_selection(&automatic, false);
        assert!(
            matches!(
                state.selection_completion(&automatic),
                SelectionCompletion::Explicit(_)
            ),
            "the automatic worker must not downgrade the joined user request"
        );
        state.cancel("main");
        assert!(
            !matches!(
                state.selection_completion(&automatic),
                SelectionCompletion::Explicit(_)
            ),
            "failed/cancelled work cannot consume that intent"
        );
    }

    #[test]
    fn primary_refresh_keeps_pending_source_authority_and_explicit_completion() {
        let mut state = starting_primary();
        state.windows.get_mut("main").unwrap().document = Some(document("source"));
        let source = DocumentAuthority {
            label: "main".into(),
            lifetime: "source".into(),
            nonce: "ready-nonce".into(),
        };
        let old = state
            .begin("gateway-primary", PRIMARY, Some(source))
            .intent
            .clone();
        state.upgrade_selection(&old, true);
        let sequence = state.selection_sequence;
        let refreshed = state.refresh_primary("gateway-primary").intent.clone();
        assert_eq!(
            state.selection_sequence, sequence,
            "automatic reprepare must preserve the admitted selection order"
        );
        assert!(!state.current(&old));
        assert!(matches!(
            state.selection_completion(&refreshed),
            SelectionCompletion::Explicit(_)
        ));
        state.windows.get_mut("main").unwrap().document = None;
        assert!(
            !state.current(&refreshed),
            "automatic endpoint refresh must not discard the original source authority"
        );
    }

    #[test]
    fn primary_reuse_requires_a_ready_document_and_switches_do_not_join_promotions() {
        let mut state = starting_primary();
        state.windows.get_mut("main").unwrap().primary_generation = Some(state.primary_generation);
        assert_eq!(
            state.primary_window(),
            Some(("main".into(), true)),
            "a nonready Primary must be rebuilt, not merely focused"
        );
        state.windows.get_mut("main").unwrap().document = Some(document("ready"));
        let source = DocumentAuthority {
            label: "main".into(),
            lifetime: "ready".into(),
            nonce: "ready-nonce".into(),
        };
        let promotion = state.begin_promotion("main", "saved-b", source);
        assert_eq!(
            state.admit_selection("main", "saved-b", false, true),
            SelectionDisposition::Replace
        );
        assert!(
            !state.current(&promotion),
            "selecting a dashboard is independent of changing Primary"
        );
    }

    #[test]
    fn expired_source_cleanup_retires_its_own_slot_without_cancelling_newer_work() {
        let mut state = starting_primary();
        state.windows.get_mut("main").unwrap().document = Some(document("source"));
        let source = DocumentAuthority {
            label: "main".into(),
            lifetime: "source".into(),
            nonce: "ready-nonce".into(),
        };
        let expired = state
            .begin("gateway-pending", "saved-b", Some(source.clone()))
            .intent
            .clone();
        state.windows.get_mut("main").unwrap().document = None;
        assert!(!state.current(&expired));
        state.cancel_intent(&expired);
        assert!(
            state.windows["gateway-pending"].pending.is_none(),
            "lost source authority must not leave a dead pending slot"
        );
        let stale = state
            .begin("gateway-pending", "saved-b", Some(source))
            .intent
            .clone();
        assert_eq!(
            state.admit_selection("gateway-pending", "saved-b", true, true),
            SelectionDisposition::Replace
        );
        let fresh = state
            .begin("gateway-pending", "saved-b", None)
            .intent
            .clone();
        state.cancel_intent(&stale);
        assert!(
            state.current(&fresh),
            "late stale cleanup must preserve the new native request"
        );
    }

    #[test]
    fn abandoned_startup_lookup_preserves_deferred_primary_but_yields_to_a_new_saved_choice() {
        let mut state = Routing::default();
        state.bootstrap_admitted();
        let lookup = state
            .reserve_initial_selection(Some(Url::parse("tauri://localhost/index.html").unwrap()))
            .unwrap();
        state.primary = starting_primary().primary;
        state.primary_generation = 1;
        state.explicit_selection();
        state.finish_initial_selection(&lookup);
        assert!(
            state.needs_primary_refresh("main"),
            "opening the manager cancels restoration without discarding ready Primary navigation"
        );
        let newer = state.begin("main", "saved-choice", None).intent.clone();
        state.finish_initial_selection(&lookup);
        assert!(!state.needs_primary_refresh("main"));
        assert!(
            state.current(&newer),
            "late lookup cancellation must not override a newer selected Gateway"
        );
    }

    #[test]
    fn primary_change_reprepares_saved_to_primary_selection_in_main_and_auxiliary_windows() {
        for label in ["main", "gateway-saved"] {
            let mut state = starting_primary();
            state.windows.insert(
                label.into(),
                WindowRoute {
                    target: "saved-b".into(),
                    document: Some(document("saved-b")),
                    ..Default::default()
                },
            );
            let source = DocumentAuthority {
                label: label.into(),
                lifetime: "saved-b".into(),
                nonce: "ready-nonce".into(),
            };
            let old = state.begin(label, PRIMARY, Some(source)).intent.clone();
            state.upgrade_selection(&old, true);
            state.primary_generation += 1;
            assert!(
                state.primary_refresh_targets().contains(&label.to_string()),
                "{label} must follow its pending Primary choice even though B is still displayed"
            );
            let new = state.refresh_primary(label).intent.clone();
            assert!(!state.current(&old));
            assert!(state.current(&new));
            assert!(matches!(
                state.selection_completion(&new),
                SelectionCompletion::Explicit(_)
            ));
            assert_eq!(
                state.windows[label].target, "saved-b",
                "repreparation must retain B until the new Primary document commits"
            );
            state.windows.get_mut(label).unwrap().document = None;
            assert!(!state.current(&new));
        }
    }

    #[test]
    fn primary_refresh_only_reprepares_live_primary_switches_or_committed_auxiliary_primary() {
        let mut state = starting_primary();
        state.windows.get_mut("main").unwrap().document = Some(document("main-source"));
        state.windows.get_mut("main").unwrap().primary_generation = Some(0);
        let main = state.begin("main", PRIMARY, None).intent.clone();
        assert!(
            !state.follows_primary(),
            "pending owner must complete instead of a second root-main replacement"
        );
        state.windows.insert(
            "gateway-committed".into(),
            WindowRoute {
                primary_generation: Some(0),
                document: Some(document("committed")),
                ..Default::default()
            },
        );
        state.begin("gateway-independent", "saved-b", None);
        state
            .windows
            .insert("gateway-empty".into(), WindowRoute::default());
        let source = DocumentAuthority {
            label: "main".into(),
            lifetime: "main-source".into(),
            nonce: "ready-nonce".into(),
        };
        state.begin_promotion("gateway-promotion", PRIMARY, source.clone());
        state.begin(
            "gateway-expired",
            PRIMARY,
            Some(DocumentAuthority {
                lifetime: "expired".into(),
                ..source
            }),
        );
        assert_eq!(
            state.primary_refresh_targets(),
            ["gateway-committed", "main"]
        );
        assert!(state.current(&main));
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn only_a_missing_remote_main_can_be_restored_by_its_original_gateway() {
        let mut fixture = crate::gateway_ws::tests::RpcFixture::new().await;
        let owner = fixture.client.generation();
        let mut state = starting_primary();
        state.primary_ownership = Some(GatewayOwnership::Remote);
        state.remote_main_owner = Some(owner);
        assert!(!state.can_restore_remote_main(owner));
        state.windows.remove("main");
        state.primary_generation += 1;
        assert!(state.can_restore_remote_main(owner));
        fixture.restart().await;
        assert!(!state.can_restore_remote_main(fixture.client.generation()));
        state.begin("main", "saved-b", None);
        assert!(!state.can_restore_remote_main(owner));
        state.windows.remove("main");
        state.primary_ownership = Some(GatewayOwnership::Local);
        assert!(!state.can_restore_remote_main(owner));
        state.primary_ownership = Some(GatewayOwnership::Remote);
        state.closing = true;
        assert!(!state.can_restore_remote_main(owner));
    }

    #[test]
    fn legacy_open_preserves_selected_recovery_and_pending_main_but_reloads_idle_remote_primary() {
        let mut state = starting_primary();
        assert_eq!(state.main_presentation(), MainPresentation::LegacyFallback);
        state.primary_ownership = Some(GatewayOwnership::Remote);
        state.windows.get_mut("main").unwrap().document = Some(document("ready"));
        state.windows.get_mut("main").unwrap().primary_generation = Some(state.primary_generation);
        assert_eq!(
            state.main_presentation(),
            MainPresentation::ReloadRemotePrimary
        );
        state.begin("main", "saved-b", None);
        assert_eq!(state.main_presentation(), MainPresentation::Preserve);
        state.cancel("main");
        state.windows.get_mut("main").unwrap().target = "saved-b".into();
        assert_eq!(state.main_presentation(), MainPresentation::Preserve);
        state.windows.get_mut("main").unwrap().target = PRIMARY.into();
        state.windows.get_mut("main").unwrap().recovery = Some(SelectionCompletion::Automatic);
        assert_eq!(state.main_presentation(), MainPresentation::Preserve);
        state.closing = true;
        assert_eq!(state.main_presentation(), MainPresentation::Preserve);
    }
}

#[cfg(test)]
#[path = "gateway_control_auth_route_tests.rs"]
mod native_control_auth_tests;
