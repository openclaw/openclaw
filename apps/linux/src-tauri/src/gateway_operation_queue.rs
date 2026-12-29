use crate::gateway::{GatewayAction, GatewaySnapshot};
use crate::gateway_windows::PromotionGuard;
use crate::installer::InstallChannel;
use crate::remote_gateway::RemoteGatewayRequest;
use std::sync::{mpsc, Arc, Mutex};
use std::thread;
use tokio::sync::oneshot;

pub(crate) enum GatewayOperation {
    Connect,
    ConnectExplicitLocal,
    ConnectRemote(RemoteGatewayRequest),
    PromoteProfile {
        request: RemoteGatewayRequest,
        guard: PromotionGuard,
    },
    RetryRemote,
    Install(InstallChannel),
    #[cfg(any(target_os = "linux", target_os = "windows", target_os = "macos"))]
    Runtime(crate::RuntimeAction),
    Action(GatewayAction),
    RecoverRemote {
        child_id: u64,
    },
}

impl GatewayOperation {
    pub(crate) fn is_remote_edit(&self) -> bool {
        matches!(self, Self::ConnectRemote(_) | Self::RetryRemote)
    }
}

pub(crate) enum GatewayOperationError {
    Action(String),
    #[cfg(any(target_os = "linux", target_os = "windows", target_os = "macos"))]
    Runtime(String),
}

struct QueuedGatewayOperation {
    operation: GatewayOperation,
    reply: Option<oneshot::Sender<Result<GatewaySnapshot, String>>>,
    selection: u64,
}

#[derive(Default)]
struct Selection {
    generation: u64,
    pending_remote_edits: usize,
}

impl Selection {
    fn advance(&mut self) {
        self.generation = self.generation.wrapping_add(1);
    }
}

pub(crate) struct GatewayOperationQueue {
    sender: mpsc::Sender<QueuedGatewayOperation>,
    selection: Arc<Mutex<Selection>>,
}

impl GatewayOperationQueue {
    pub(crate) fn new<F, E>(sink: F, show_error: E) -> Self
    where
        F: Fn(GatewayOperation, u64) -> Result<GatewaySnapshot, String> + Send + Sync + 'static,
        E: Fn(GatewayOperationError) + Send + Sync + 'static,
    {
        let (sender, receiver) = mpsc::channel::<QueuedGatewayOperation>();
        let selection = Arc::new(Mutex::new(Selection::default()));
        let current = Arc::clone(&selection);
        thread::Builder::new()
            .name("openclaw-gateway-operations".to_string())
            .spawn(move || {
                for request in receiver {
                    if matches!(request.operation, GatewayOperation::RecoverRemote { .. })
                        && current.lock().expect("selection").generation != request.selection
                    {
                        continue;
                    }
                    #[cfg(any(target_os = "linux", target_os = "windows", target_os = "macos"))]
                    let runtime_action = matches!(&request.operation, GatewayOperation::Runtime(_));
                    let remote_edit = request.operation.is_remote_edit();
                    let result = sink(request.operation, request.selection);
                    if let Some(reply) = request.reply {
                        // A newer selection changes who can publish, not which
                        // admitted edits still have a result to deliver.
                        if remote_edit {
                            current.lock().expect("selection").pending_remote_edits -= 1;
                        }
                        let _ = reply.send(result);
                    } else if let Err(error) = result {
                        #[cfg(any(
                            target_os = "linux",
                            target_os = "windows",
                            target_os = "macos"
                        ))]
                        if runtime_action {
                            show_error(GatewayOperationError::Runtime(error));
                            continue;
                        }
                        show_error(GatewayOperationError::Action(error));
                    }
                }
            })
            .expect("gateway operation worker should start");
        Self { sender, selection }
    }

    pub(crate) fn selection_is_current(&self, expected: u64) -> bool {
        self.current_selection() == expected
    }

    pub(crate) fn current_selection(&self) -> u64 {
        self.selection.lock().expect("selection").generation
    }

    pub(crate) fn while_current<T>(&self, expected: u64, publish: impl FnOnce() -> T) -> Option<T> {
        let selection = self.selection.lock().expect("selection");
        (selection.generation == expected).then(publish)
    }

    #[cfg(any(target_os = "linux", test))]
    pub(crate) fn present_or_connect(
        &self,
        present: impl FnOnce(bool) -> Result<bool, String>,
    ) -> Result<(), String> {
        // Serialize the entire Open action with Save and Retry. Even the tray's
        // final Connect fallback must not supersede an edit admitted after Open.
        let mut selection = self.selection.lock().expect("selection");
        if !present(selection.pending_remote_edits != 0)? {
            self.submit_locked(&mut selection, GatewayOperation::Connect, None)?;
        }
        Ok(())
    }

    pub(crate) fn invalidate_recovery(&self) {
        self.selection.lock().expect("selection").advance();
    }

    pub(crate) fn submit_recovery(&self, child_id: u64) {
        self.submit_detached(GatewayOperation::RecoverRemote { child_id });
    }

    #[cfg(any(not(target_os = "linux"), test))]
    pub(crate) fn submit_connect(&self) {
        self.submit_detached(GatewayOperation::Connect);
    }

    pub(crate) fn submit_action(&self, action: GatewayAction) {
        self.submit_detached(GatewayOperation::Action(action));
    }

    #[cfg(any(target_os = "linux", target_os = "windows", target_os = "macos"))]
    pub(crate) fn submit_runtime(&self, action: crate::RuntimeAction) {
        self.submit_detached(GatewayOperation::Runtime(action));
    }

    pub(crate) fn execute(
        &self,
        operation: GatewayOperation,
    ) -> impl std::future::Future<Output = Result<GatewaySnapshot, String>> {
        let (reply, receiver) = oneshot::channel();
        // Admission survives replacement of the renderer awaiting this reply.
        let admitted = self.submit(operation, Some(reply));
        async move {
            admitted?;
            receiver
                .await
                .map_err(|_| "Gateway operation worker stopped unexpectedly.".to_string())?
        }
    }

    fn submit_detached(&self, operation: GatewayOperation) {
        let _ = self.submit(operation, None);
    }

    fn submit(
        &self,
        operation: GatewayOperation,
        reply: Option<oneshot::Sender<Result<GatewaySnapshot, String>>>,
    ) -> Result<(), String> {
        let mut selection = self.selection.lock().expect("selection");
        self.submit_locked(&mut selection, operation, reply)
    }

    fn submit_locked(
        &self,
        selection: &mut Selection,
        operation: GatewayOperation,
        reply: Option<oneshot::Sender<Result<GatewaySnapshot, String>>>,
    ) -> Result<(), String> {
        // Recovery follows the latest explicit intent in FIFO order without
        // replacing it; explicit submissions invalidate older automatic work.
        if !matches!(operation, GatewayOperation::RecoverRemote { .. }) {
            selection.advance();
        }
        let remote_edit = reply.is_some() && operation.is_remote_edit();
        self.sender
            .send(QueuedGatewayOperation {
                operation,
                reply,
                selection: selection.generation,
            })
            .map_err(|_| "Gateway operation queue is unavailable.".to_string())?;
        if remote_edit {
            selection.pending_remote_edits += 1;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::{GatewayOperation, GatewayOperationQueue};
    use crate::gateway::GatewayAction;
    use std::sync::{mpsc, Arc, Barrier};
    use std::thread;
    use std::time::Duration;

    #[derive(Debug, Eq, PartialEq)]
    enum ObservedOperation {
        Stop,
        Connect,
    }

    #[test]
    fn open_keeps_admission_locked_through_the_tray_fallback() {
        let (sender, receiver) = mpsc::channel();
        let queue = GatewayOperationQueue::new(
            move |op, selection| {
                assert!(matches!(op, GatewayOperation::Connect));
                sender.send(selection).unwrap();
                Ok(crate::gateway::GatewaySnapshot::remote_opening())
            },
            |_| unreachable!(),
        );
        for handled in [true, false] {
            queue
                .present_or_connect(|editing| {
                    assert!(!editing);
                    assert!(matches!(
                        queue.selection.try_lock(),
                        Err(std::sync::TryLockError::WouldBlock)
                    ));
                    Ok(handled)
                })
                .unwrap();
            assert_eq!(queue.current_selection(), u64::from(!handled));
        }
        assert_eq!(receiver.recv_timeout(Duration::from_secs(1)).unwrap(), 1);
    }

    #[test]
    fn admitted_connection_survives_discarding_the_launch_pages_reply() {
        let (sender, receiver) = mpsc::channel();
        let queue = GatewayOperationQueue::new(
            move |operation, _| {
                assert!(matches!(operation, GatewayOperation::Connect));
                sender.send(()).unwrap();
                Ok(crate::gateway::GatewaySnapshot::remote_opening())
            },
            |_| {},
        );
        let reply = queue.execute(GatewayOperation::Connect);
        drop(reply);
        receiver
            .recv_timeout(Duration::from_secs(1))
            .expect("Primary must connect after the launch page is replaced");
    }

    #[test]
    fn executes_every_rapid_submission_in_order() {
        let (sender, receiver) = mpsc::channel();
        let queue = GatewayOperationQueue::new(
            move |operation, _| {
                let observed = match operation {
                    GatewayOperation::Connect => 0,
                    GatewayOperation::Action(GatewayAction::Stop) => 1,
                    _ => panic!("unexpected operation"),
                };
                sender.send(observed).expect("record operation");
                Err("test operation".to_string())
            },
            |_| {},
        );
        let expected = (0..256).map(|index| index % 2).collect::<Vec<_>>();
        for operation in &expected {
            if *operation == 0 {
                queue.submit_connect();
            } else {
                queue.submit_action(GatewayAction::Stop);
            }
        }
        let observed = (0..expected.len())
            .map(|_| {
                receiver
                    .recv_timeout(Duration::from_secs(1))
                    .expect("operation should execute")
            })
            .collect::<Vec<_>>();
        assert_eq!(observed, expected);
    }

    #[test]
    fn selection_submission_invalidates_queued_recovery_without_dropping_explicit_work() {
        let entered = Arc::new(Barrier::new(2));
        let release = Arc::new(Barrier::new(2));
        let worker_entered = Arc::clone(&entered);
        let worker_release = Arc::clone(&release);
        let (sender, receiver) = mpsc::channel();
        let queue = Arc::new(GatewayOperationQueue::new(
            move |operation, _| {
                let observed = match operation {
                    GatewayOperation::Action(GatewayAction::Stop) => {
                        worker_entered.wait();
                        worker_release.wait();
                        ObservedOperation::Stop
                    }
                    GatewayOperation::Connect => ObservedOperation::Connect,
                    _ => panic!("obsolete recovery executed"),
                };
                sender.send(observed).unwrap();
                Err("fixture".to_string())
            },
            |_| {},
        ));
        queue.submit_action(GatewayAction::Stop);
        entered.wait();
        queue.submit_recovery(23);
        let connect_queue = Arc::clone(&queue);
        let connect_submitter = thread::spawn(move || connect_queue.submit_connect());
        connect_submitter.join().expect("connect submitter");
        assert!(
            !queue.selection_is_current(1),
            "invalidation must precede execution"
        );
        release.wait();
        let observed = (0..2)
            .map(|_| receiver.recv_timeout(Duration::from_secs(5)).unwrap())
            .collect::<Vec<_>>();
        assert_eq!(
            observed,
            [ObservedOperation::Stop, ObservedOperation::Connect]
        );
    }

    #[test]
    fn recovery_captures_latest_intent_and_follows_earlier_explicit_work() {
        for retry_succeeds in [false, true] {
            let entered = Arc::new(Barrier::new(2));
            let release = Arc::new(Barrier::new(2));
            let worker_entered = Arc::clone(&entered);
            let worker_release = Arc::clone(&release);
            let (sender, receiver) = mpsc::channel();
            let queue = GatewayOperationQueue::new(
                move |operation, selection| {
                    let kind = match operation {
                        GatewayOperation::Action(GatewayAction::Stop) => {
                            worker_entered.wait();
                            worker_release.wait();
                            "stop"
                        }
                        GatewayOperation::RetryRemote => "retry",
                        GatewayOperation::RecoverRemote { child_id } => {
                            assert_eq!(child_id, 23);
                            "recovery"
                        }
                        _ => panic!("unexpected operation"),
                    };
                    sender.send((kind, selection)).unwrap();
                    if kind == "retry" && retry_succeeds {
                        Ok(crate::gateway::GatewaySnapshot::remote_opening())
                    } else {
                        Err("fixture failure".to_string())
                    }
                },
                |_| {},
            );
            queue.submit_action(GatewayAction::Stop);
            entered.wait();
            queue.submit_detached(GatewayOperation::RetryRemote);
            queue.submit_recovery(23);
            assert_eq!(queue.current_selection(), 2, "recovery is not new intent");
            release.wait();
            let observed = (0..3)
                .map(|_| receiver.recv_timeout(Duration::from_secs(5)).unwrap())
                .collect::<Vec<_>>();
            assert_eq!(observed, [("stop", 1), ("retry", 2), ("recovery", 2)]);
        }
    }
}
