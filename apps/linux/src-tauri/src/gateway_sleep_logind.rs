use crate::gateway_sleep::{
    GatewaySleepCycleController, GatewaySleepDriver, GatewaySleepRoute, SleepFuture,
    SleepPrepareOutcome,
};
use crate::gateway_sleep_logind_listener::{run_listener, BeginSleepCycleHook, EndSleepCycleHook};
use crate::gateway_ws::GatewayClient;
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Manager};
use uuid::Uuid;

struct LogindSleepDriver {
    gateway: GatewayClient,
}

impl GatewaySleepDriver for LogindSleepDriver {
    fn current_route(&self) -> Option<GatewaySleepRoute> {
        self.gateway.sleep_route()
    }

    fn prepare(
        &self,
        request_id: String,
        route: GatewaySleepRoute,
    ) -> SleepFuture<Result<SleepPrepareOutcome, String>> {
        let gateway = self.gateway.clone();
        Box::pin(async move { gateway.suspend_prepare(request_id, route).await })
    }

    fn resume(
        &self,
        suspension_id: String,
        route: GatewaySleepRoute,
    ) -> SleepFuture<Result<(), String>> {
        let gateway = self.gateway.clone();
        Box::pin(async move {
            gateway.suspend_resume(suspension_id, route).await?;
            Ok(())
        })
    }

    fn refresh(&self) -> SleepFuture<()> {
        self.gateway.resume_reconnect();
        Box::pin(std::future::ready(()))
    }

    fn log(&self, message: String) {
        eprintln!("Gateway sleep: {message}");
    }
}

pub(crate) struct SleepBridge {
    task: Mutex<Option<tauri::async_runtime::JoinHandle<()>>>,
}

impl SleepBridge {
    pub(crate) fn start(app: AppHandle) -> Self {
        let gateway = app.state::<GatewayClient>().inner().clone();
        // The driver task stays parked outside Quick Chat or a sleep cycle, so starting it here
        // does not widen the companion's normal Gateway connection lifetime.
        gateway.activate(app.clone());
        let begin_gateway = gateway.clone();
        let end_gateway = gateway.clone();
        let controller = Arc::new(GatewaySleepCycleController::new(
            format!("linux-sleep-{}", Uuid::new_v4()),
            Arc::new(LogindSleepDriver { gateway }),
        ));
        let begin_sleep_cycle: BeginSleepCycleHook = Arc::new(move || {
            // A remote or unconfigured route must not activate the driver.
            if begin_gateway.sleep_route().is_none() {
                return false;
            }
            begin_gateway.begin_sleep_cycle();
            true
        });
        let end_sleep_cycle: EndSleepCycleHook = Arc::new(move || end_gateway.end_sleep_cycle());
        let task = tauri::async_runtime::spawn(async move {
            if let Err(error) = run_listener(controller, begin_sleep_cycle, end_sleep_cycle).await {
                eprintln!("Gateway sleep listener unavailable: {error}");
            }
        });
        Self {
            task: Mutex::new(Some(task)),
        }
    }

    pub(crate) fn shutdown(&self) {
        if let Some(task) = self
            .task
            .lock()
            .expect("sleep bridge mutex poisoned")
            .take()
        {
            task.abort();
        }
    }
}
