use std::future::Future;
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::time::Duration;

const RESUME_ATTEMPTS: usize = 3;
const RESUME_RETRY_DELAY: Duration = Duration::from_secs(2);

pub(crate) type SleepFuture<T> = Pin<Box<dyn Future<Output = T> + Send>>;

#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) enum SleepPrepareOutcome {
    Ready { suspension_id: String },
    Busy,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) struct GatewaySleepRoute {
    pub(crate) ws_url: String,
    pub(crate) generation: u64,
}

pub(crate) trait GatewaySleepDriver: Send + Sync + 'static {
    fn current_route(&self) -> Option<GatewaySleepRoute>;
    fn prepare(
        &self,
        request_id: String,
        route: GatewaySleepRoute,
    ) -> SleepFuture<Result<SleepPrepareOutcome, String>>;
    fn resume(
        &self,
        suspension_id: String,
        route: GatewaySleepRoute,
    ) -> SleepFuture<Result<(), String>>;
    fn refresh(&self) -> SleepFuture<()> {
        Box::pin(std::future::ready(()))
    }
    fn retry_delay(&self, delay: Duration) -> SleepFuture<()> {
        Box::pin(tokio::time::sleep(delay))
    }
    fn log(&self, _message: String) {}
}

struct HeldSuspension {
    id: String,
    route: GatewaySleepRoute,
}

#[derive(Clone)]
pub(crate) struct GatewaySleepCycleController {
    request_id: String,
    driver: Arc<dyn GatewaySleepDriver>,
    suspension: Arc<Mutex<Option<HeldSuspension>>>,
}

impl GatewaySleepCycleController {
    pub(crate) fn new(request_id: String, driver: Arc<dyn GatewaySleepDriver>) -> Self {
        Self {
            request_id,
            driver,
            suspension: Arc::new(Mutex::new(None)),
        }
    }

    pub(crate) async fn will_sleep(&self) {
        // The listener awaits preparation before it can consume the wake signal.
        let Some(route) = self.driver.current_route() else {
            return;
        };
        match self
            .driver
            .prepare(self.request_id.clone(), route.clone())
            .await
        {
            Ok(SleepPrepareOutcome::Ready { suspension_id }) => {
                if self.driver.current_route().as_ref() != Some(&route) {
                    self.log_route_changed();
                    return;
                }
                *self
                    .suspension
                    .lock()
                    .expect("gateway sleep state mutex poisoned") = Some(HeldSuspension {
                    id: suspension_id,
                    route,
                });
            }
            Ok(SleepPrepareOutcome::Busy) => {
                self.driver
                    .log("gateway sleep preparation skipped because the gateway is busy".into());
            }
            Err(error) => {
                self.driver
                    .log(format!("gateway sleep preparation failed: {error}"));
            }
        }
    }

    pub(crate) fn did_wake(&self) -> impl Future<Output = ()> + Send + 'static {
        // Take the lease at the signal, before the recovery task is scheduled.
        let suspension = self
            .suspension
            .lock()
            .expect("gateway sleep state mutex poisoned")
            .take();
        let controller = self.clone();
        async move {
            if controller.driver.current_route().is_none() {
                if suspension.is_some() {
                    controller.log_route_changed();
                }
                return;
            }
            controller.driver.refresh().await;
            if let Some(suspension) = suspension {
                controller.resume_with_retries(suspension).await;
            }
        }
    }

    fn log_route_changed(&self) {
        self.driver.log(
            "dropping gateway sleep lease: route/mode changed across sleep; lease will self-expire"
                .into(),
        );
    }

    async fn resume_with_retries(&self, suspension: HeldSuspension) {
        for attempt in 1..=RESUME_ATTEMPTS {
            if self.driver.current_route().as_ref() != Some(&suspension.route) {
                self.log_route_changed();
                return;
            }
            match self
                .driver
                .resume(suspension.id.clone(), suspension.route.clone())
                .await
            {
                Ok(()) => return,
                Err(error) => {
                    self.driver.log(format!(
                        "gateway wake resume attempt {attempt} failed: {error}"
                    ));
                    if attempt < RESUME_ATTEMPTS {
                        self.driver.retry_delay(RESUME_RETRY_DELAY).await;
                    }
                }
            }
        }
        self.driver
            .log("giving up on gateway wake resume; lease will self-expire".into());
    }
}
