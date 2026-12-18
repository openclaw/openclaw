use crate::gateway_sleep::{
    GatewaySleepCycleController, GatewaySleepDriver, GatewaySleepRoute, SleepFuture,
    SleepPrepareOutcome,
};
use std::{
    sync::{
        atomic::{AtomicUsize, Ordering},
        Arc, Mutex,
    },
    time::Duration,
};

fn local_route(url: &str, generation: u64) -> GatewaySleepRoute {
    GatewaySleepRoute {
        ws_url: url.to_string(),
        generation,
    }
}

struct TestSleepDriver {
    route: Mutex<Option<GatewaySleepRoute>>,
    prepare_outcome: Result<SleepPrepareOutcome, String>,
    fail_resume_attempts: usize,
    delay_replacement: Option<Option<GatewaySleepRoute>>,
    events: Mutex<Vec<&'static str>>,
    request_ids: Mutex<Vec<String>>,
    logs: Mutex<Vec<String>>,
    resumes: AtomicUsize,
    refreshes: AtomicUsize,
    delays: AtomicUsize,
}

impl TestSleepDriver {
    fn new(url: &str) -> Arc<Self> {
        Arc::new(Self {
            route: Mutex::new(Some(local_route(url, 1))),
            prepare_outcome: Ok(SleepPrepareOutcome::Ready {
                suspension_id: "suspension-1".into(),
            }),
            fail_resume_attempts: 0,
            delay_replacement: None,
            events: Mutex::new(Vec::new()),
            request_ids: Mutex::new(Vec::new()),
            logs: Mutex::new(Vec::new()),
            resumes: AtomicUsize::new(0),
            refreshes: AtomicUsize::new(0),
            delays: AtomicUsize::new(0),
        })
    }

    fn controller(self: &Arc<Self>) -> GatewaySleepCycleController {
        GatewaySleepCycleController::new("linux-sleep-test-run".into(), Arc::clone(self) as _)
    }

    fn set_route(&self, route: Option<GatewaySleepRoute>) {
        *self.route.lock().unwrap() = route;
    }
}

impl GatewaySleepDriver for TestSleepDriver {
    fn current_route(&self) -> Option<GatewaySleepRoute> {
        self.route.lock().expect("route mutex poisoned").clone()
    }

    fn prepare(
        &self,
        request_id: String,
        _route: GatewaySleepRoute,
    ) -> SleepFuture<Result<SleepPrepareOutcome, String>> {
        self.request_ids.lock().unwrap().push(request_id);
        self.events.lock().unwrap().push("prepare");
        let outcome = self.prepare_outcome.clone();
        Box::pin(std::future::ready(outcome))
    }

    fn resume(
        &self,
        _suspension_id: String,
        _route: GatewaySleepRoute,
    ) -> SleepFuture<Result<(), String>> {
        let attempt = self.resumes.fetch_add(1, Ordering::SeqCst);
        self.events.lock().unwrap().push("resume");
        let result = if attempt < self.fail_resume_attempts {
            Err("transport failed".into())
        } else {
            Ok(())
        };
        Box::pin(std::future::ready(result))
    }

    fn refresh(&self) -> SleepFuture<()> {
        self.refreshes.fetch_add(1, Ordering::SeqCst);
        self.events.lock().unwrap().push("refresh");
        Box::pin(std::future::ready(()))
    }

    fn retry_delay(&self, _delay: Duration) -> SleepFuture<()> {
        self.delays.fetch_add(1, Ordering::SeqCst);
        if let Some(replacement) = &self.delay_replacement {
            self.set_route(replacement.clone());
        }
        Box::pin(std::future::ready(()))
    }

    fn log(&self, message: String) {
        self.logs.lock().unwrap().push(message);
    }
}

#[tokio::test]
async fn ready_preparation_resumes_once_after_refresh() {
    let driver = TestSleepDriver::new("ws://127.0.0.1:18789");
    let controller = driver.controller();

    controller.will_sleep().await;
    controller.did_wake().await;
    controller.did_wake().await;

    assert_eq!(
        *driver.request_ids.lock().unwrap(),
        ["linux-sleep-test-run"]
    );
    assert_eq!(
        *driver.events.lock().unwrap(),
        ["prepare", "refresh", "resume", "refresh"]
    );
}

#[tokio::test]
async fn unsuccessful_preparation_refreshes_without_resuming() {
    for (prepare_outcome, expected_log) in [
        (
            Ok(SleepPrepareOutcome::Busy),
            "gateway sleep preparation skipped because the gateway is busy",
        ),
        (
            Err("prepare failed".to_string()),
            "gateway sleep preparation failed: prepare failed",
        ),
    ] {
        let driver = Arc::new(TestSleepDriver {
            prepare_outcome,
            ..Arc::try_unwrap(TestSleepDriver::new("ws://127.0.0.1:18789"))
                .ok()
                .unwrap()
        });
        let controller = driver.controller();

        controller.will_sleep().await;
        controller.did_wake().await;

        assert_eq!(driver.resumes.load(Ordering::SeqCst), 0);
        assert_eq!(driver.refreshes.load(Ordering::SeqCst), 1);
        assert_eq!(*driver.logs.lock().unwrap(), [expected_log]);
    }
}

#[tokio::test]
async fn changed_route_drops_the_suspension() {
    let driver = TestSleepDriver::new("ws://127.0.0.1:18789");
    let controller = driver.controller();

    controller.will_sleep().await;
    driver.set_route(Some(local_route("ws://127.0.0.1:19001", 2)));
    controller.did_wake().await;

    assert_eq!(driver.resumes.load(Ordering::SeqCst), 0);
    assert_eq!(driver.refreshes.load(Ordering::SeqCst), 1);
    assert_eq!(
        *driver.logs.lock().unwrap(),
        ["dropping gateway sleep lease: route/mode changed across sleep; lease will self-expire"]
    );
}

#[tokio::test]
async fn missing_or_remote_route_drops_a_held_suspension() {
    let driver = TestSleepDriver::new("ws://127.0.0.1:18789");
    let controller = driver.controller();

    controller.will_sleep().await;
    driver.set_route(None);
    controller.did_wake().await;
    driver.set_route(Some(local_route("ws://127.0.0.1:18789", 3)));
    controller.did_wake().await;

    assert_eq!(driver.resumes.load(Ordering::SeqCst), 0);
    assert_eq!(driver.refreshes.load(Ordering::SeqCst), 1);
    assert_eq!(driver.logs.lock().unwrap().len(), 1);
}

#[tokio::test]
async fn resume_retries_only_on_its_original_route() {
    for (replacement, unchanged) in [
        (Some(local_route("ws://127.0.0.1:18789", 1)), true),
        (Some(local_route("ws://127.0.0.1:19001", 2)), false),
        (None, false),
        (Some(local_route("ws://127.0.0.1:18789", 3)), false),
    ] {
        let driver = Arc::new(TestSleepDriver {
            prepare_outcome: Ok(SleepPrepareOutcome::Ready {
                suspension_id: "suspension-retry".into(),
            }),
            fail_resume_attempts: 1,
            delay_replacement: Some(replacement),
            ..Arc::try_unwrap(TestSleepDriver::new("ws://127.0.0.1:18789"))
                .ok()
                .unwrap()
        });
        let controller = driver.controller();

        controller.will_sleep().await;
        controller.did_wake().await;

        assert_eq!(
            driver.resumes.load(Ordering::SeqCst),
            if unchanged { 2 } else { 1 }
        );
        assert_eq!(driver.delays.load(Ordering::SeqCst), 1);
    }
}

#[tokio::test]
async fn resume_exhausts_three_attempts_and_clears_the_lease() {
    let driver = Arc::new(TestSleepDriver {
        prepare_outcome: Ok(SleepPrepareOutcome::Ready {
            suspension_id: "suspension-exhaust".into(),
        }),
        fail_resume_attempts: usize::MAX,
        ..Arc::try_unwrap(TestSleepDriver::new("ws://127.0.0.1:18789"))
            .ok()
            .unwrap()
    });
    let controller = driver.controller();

    controller.will_sleep().await;
    controller.did_wake().await;

    assert_eq!(driver.resumes.load(Ordering::SeqCst), 3);
    assert!(driver
        .logs
        .lock()
        .unwrap()
        .iter()
        .any(|log| log.contains("giving up")));

    controller.did_wake().await;
    assert_eq!(driver.resumes.load(Ordering::SeqCst), 3);
}
