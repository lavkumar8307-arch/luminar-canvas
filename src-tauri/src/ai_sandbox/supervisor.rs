// src-tauri/src/ai_sandbox/supervisor.rs
// Ring 4: Fault-isolated AI sandbox supervisor (panic + timeout watchdog + circuit breaker).
// MUST remain isolated: no dependency on engines or UI state.

use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{sync_channel, RecvTimeoutError};
use std::thread;
use std::time::Duration;

use serde::{Deserialize, Serialize};

/// Total faults (panics + timeouts) at which the circuit breaker trips.
const CIRCUIT_BREAKER_THRESHOLD: u64 = 5;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SandboxHealth {
    pub panics_caught: u64,
    pub timeouts_caught: u64,
    pub circuit_broken: bool,
}

#[derive(Debug, Default)]
pub struct AiSandboxSupervisor {
    panics_caught: AtomicU64,
    timeouts_caught: AtomicU64,
    circuit_broken: AtomicBool,
}

impl AiSandboxSupervisor {
    pub fn new() -> Self {
        Self {
            panics_caught: AtomicU64::new(0),
            timeouts_caught: AtomicU64::new(0),
            circuit_broken: AtomicBool::new(false),
        }
    }

    /// Runs `task` on an isolated worker thread guarded by a panic catcher and a timeout.
    ///
    /// A timed-out worker cannot be killed safely; it is detached and its late result is
    /// discarded (the channel receiver is dropped, so the worker's send simply fails).
    pub fn execute_sandboxed<F, T>(
        &self,
        task_name: &str,
        timeout_ms: u64,
        task: F,
    ) -> Result<T, String>
    where
        F: FnOnce() -> Result<T, String> + Send + 'static,
        T: Send + 'static,
    {
        if self.circuit_broken.load(Ordering::SeqCst) {
            return Err(format!(
                "AI sandbox circuit breaker open: '{}' rejected (call reset() to re-enable)",
                task_name
            ));
        }

        let (tx, rx) = sync_channel::<thread::Result<Result<T, String>>>(1);

        let spawn_result = thread::Builder::new()
            .name(format!("ai-sandbox-{task_name}"))
            .spawn(move || {
                let outcome = catch_unwind(AssertUnwindSafe(task));
                // Receiver may already be gone after a timeout; ignore the send error.
                let _ = tx.send(outcome);
            });

        if let Err(e) = spawn_result {
            return Err(format!(
                "AI sandbox failed to spawn worker for {}: {}",
                task_name, e
            ));
        }

        match rx.recv_timeout(Duration::from_millis(timeout_ms)) {
            Ok(Ok(Ok(val))) => Ok(val),
            Ok(Ok(Err(e))) => Err(e),
            Ok(Err(_panic_payload)) => {
                self.panics_caught.fetch_add(1, Ordering::SeqCst);
                self.check_circuit_breaker();
                Err(format!("AI sandbox panic isolated in {}", task_name))
            }
            Err(RecvTimeoutError::Timeout) => {
                self.timeouts_caught.fetch_add(1, Ordering::SeqCst);
                self.check_circuit_breaker();
                Err(format!(
                    "AI sandbox timeout ({}ms) in {}",
                    timeout_ms, task_name
                ))
            }
            Err(RecvTimeoutError::Disconnected) => {
                // Worker died without sending a result: treat as an isolated panic.
                self.panics_caught.fetch_add(1, Ordering::SeqCst);
                self.check_circuit_breaker();
                Err(format!("AI sandbox panic isolated in {}", task_name))
            }
        }
    }

    pub fn health(&self) -> SandboxHealth {
        SandboxHealth {
            panics_caught: self.panics_caught.load(Ordering::SeqCst),
            timeouts_caught: self.timeouts_caught.load(Ordering::SeqCst),
            circuit_broken: self.circuit_broken.load(Ordering::SeqCst),
        }
    }

    /// Clears fault counters and re-enables the sandbox.
    pub fn reset(&self) {
        self.panics_caught.store(0, Ordering::SeqCst);
        self.timeouts_caught.store(0, Ordering::SeqCst);
        self.circuit_broken.store(false, Ordering::SeqCst);
    }

    fn check_circuit_breaker(&self) {
        let total = self.panics_caught.load(Ordering::SeqCst)
            + self.timeouts_caught.load(Ordering::SeqCst);
        if total >= CIRCUIT_BREAKER_THRESHOLD {
            self.circuit_broken.store(true, Ordering::SeqCst);
        }
    }
}


