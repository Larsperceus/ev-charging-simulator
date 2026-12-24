//! Load generator for OCPP 1.6 central systems. Only for test environments that are meant for this.

mod charger;
mod config;
mod connection;
mod metrics;

use config::Config;
use metrics::{Metrics, Report};
use std::{path::Path, process::ExitCode, sync::{atomic::AtomicUsize, Arc}, time::Duration};
use tokio::{task::JoinSet, time::{interval, sleep, sleep_until, timeout_at, Instant}};

const FINISH: Duration = Duration::from_secs(15);
/// Above this, finding a free port takes the operating system so long that it slows down the test.
const CHARGERS_PER_ADDRESS: usize = 14_000;
const USAGE: &str = "Usage: ocpp-load <load-test.json> [--json]\n\n--json  print the report as JSON";

async fn run(config: Config) -> Result<Report, String> {
    let total = config.chargers.len();
    let mut addresses = std::collections::HashMap::new();
    for url in config.chargers.iter().map(|c| c.url.as_ref().unwrap_or(&config.url)) {
        if !addresses.contains_key(url) { addresses.insert(url.clone(), connection::resolve(url).await?); }
    }
    let per_address = total / config.local_addresses.len().max(1);
    if per_address > CHARGERS_PER_ADDRESS {
        eprintln!("Warning: {per_address} chargers per IP address of this computer. Above {CHARGERS_PER_ADDRESS} the network ports run out: use more localAddresses.");
    }
    let begin = Instant::now();
    let end = begin + Duration::from_secs_f64((total - 1) as f64 / config.ramp_up) + config.duration;
    let shared = Arc::new(charger::Shared {
        session: config.session, url: config.url, addresses, local_addresses: config.local_addresses,
        tls: connection::tls()?, metrics: Metrics::default(), next_tag: AtomicUsize::new(0), end, finish: end + FINISH,
    });

    let watch = tokio::spawn({
        let shared = shared.clone();
        async move {
            let mut progress = interval(Duration::from_secs(5));
            loop {
                let before = Instant::now();
                sleep(Duration::from_millis(20)).await;
                if before < shared.end { shared.metrics.delay((before.elapsed().as_secs_f64() * 1e3 - 20.0).max(0.0)); }
                if futures_util::FutureExt::now_or_never(progress.tick()).is_some() {
                    eprintln!("{:>5} s  {} of {total} connected", begin.elapsed().as_secs(), shared.metrics.connected_now());
                }
            }
        }
    });

    let mut running = JoinSet::new();
    for (i, charger) in config.chargers.into_iter().enumerate() {
        sleep_until(begin + Duration::from_secs_f64(i as f64 / config.ramp_up)).await;
        let shared = shared.clone();
        running.spawn(async move { charger::run(i, charger, &shared).await });
    }
    // Leave no open transactions behind in the CSMS
    let _ = timeout_at(shared.finish + Duration::from_secs(1), async { while running.join_next().await.is_some() {} }).await;
    watch.abort();
    Ok(shared.metrics.report(total, (end - begin).as_secs_f64(), &config.thresholds))
}

/// Every connection is an open file, and the default limit is often only 1024.
#[cfg(unix)]
fn allow_open_files(needed: u64) -> Result<(), String> {
    let mut limit = libc::rlimit { rlim_cur: 0, rlim_max: 0 };
    // SAFETY: both calls get a pointer to a valid rlimit
    unsafe {
        if libc::getrlimit(libc::RLIMIT_NOFILE, &raw mut limit) != 0 { return Ok(()); }
        if (limit.rlim_cur as u64) < needed {
            limit.rlim_cur = limit.rlim_max;
            libc::setrlimit(libc::RLIMIT_NOFILE, &raw const limit);
        }
    }
    if (limit.rlim_cur as u64) < needed {
        return Err(format!("This test needs {needed} open files, but the limit is {}. Raise it with: ulimit -Hn {needed} (as root)", limit.rlim_cur));
    }
    Ok(())
}
#[cfg(not(unix))]
fn allow_open_files(_: u64) -> Result<(), String> { Ok(()) }

fn start() -> Result<bool, String> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let json = args.iter().any(|arg| arg == "--json");
    let [file] = &args.iter().filter(|arg| *arg != "--json").collect::<Vec<_>>()[..] else { return Err(USAGE.into()) };
    if file.starts_with('-') { return Err(USAGE.into()); }
    let path = Path::new(file.as_str());
    let text = std::fs::read_to_string(path).map_err(|e| format!("Cannot read {file}: {e}"))?;
    let config = config::parse(&text, path.parent().unwrap_or(Path::new(".")))?;
    allow_open_files(config.chargers.len() as u64 + 64)?;
    let report = tokio::runtime::Builder::new_multi_thread().enable_all().build().map_err(|e| e.to_string())?.block_on(run(config))?;
    if json { println!("{}", serde_json::to_string_pretty(&report).map_err(|e| e.to_string())?); } else { print!("{}", report.text()); }
    Ok(report.passed)
}

/// 0 when passed, 1 when not, 2 when the test could not run.
fn main() -> ExitCode {
    match start() {
        Ok(true) => ExitCode::SUCCESS,
        Ok(false) => ExitCode::from(1),
        Err(problem) => { eprintln!("{problem}"); ExitCode::from(2) }
    }
}

#[cfg(test)]
#[path = "../examples/mock_csms.rs"]
#[allow(dead_code)]
mod mock_csms;

#[cfg(test)]
mod tests {
    use super::*;
    use mock_csms::{Csms, Options};
    use serde_json::{json, Value};

    async fn load(options: Options, extra: Value) -> (Value, Arc<Csms>) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("ws://{}/ocpp", listener.local_addr().unwrap());
        let csms = Arc::new(Csms::new(Options { record: true, ..options }));
        tokio::spawn(csms.clone().serve(listener));
        let mut test = json!({
            "chargers": 5, "csmsUrl": url, "rampUp": 1000, "duration": "1500ms",
            "session": { "minutes": 0.005, "meterInterval": 0.1, "pause": 0.1 }
        });
        test.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
        let config = config::parse(&test.to_string(), Path::new(".")).unwrap();
        (serde_json::to_value(run(config).await.unwrap()).unwrap(), csms)
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn every_connector_runs_sessions_and_nothing_stays_open() {
        let (report, csms) = load(Options::default(), json!({
            "defaults": { "connectors": 2 }, "thresholds": { "errors": 0, "p99": 500 },
            "session": { "minutes": 0.005, "meterInterval": 0.1, "pause": 0.1, "idTags": ["A", "B"] }
        })).await;
        assert_eq!(report["passed"], true, "{report:#}");
        assert_eq!((&report["connected"], &report["errorRate"]), (&json!(5), &json!(0.0)));
        assert!(report["sessions"]["completed"].as_u64().unwrap() >= 10);
        let (starts, stops) = (csms.of("StartTransaction"), csms.of("StopTransaction"));
        assert_eq!(starts.len(), stops.len());
        for key in ["A", "B"] { assert!(starts.iter().any(|(_, p)| p["idTag"] == key)); }
        for key in [1, 2] { assert!(starts.iter().any(|(_, p)| p["connectorId"] == key)); }
        assert!(stops.iter().all(|(_, p)| p["meterStop"].is_i64() && p["transactionId"].as_i64() > Some(0)));
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_session_has_the_messages_of_the_simulator_in_the_same_order() {
        let (_, csms) = load(Options::default(), json!({
            "chargers": ["EV 1"], "duration": "600ms", "session": { "minutes": 0.005, "meterInterval": 0.2, "pause": 60 }
        })).await;
        let calls: Vec<String> = csms.calls().iter().map(|(id, action, p)| {
            assert_eq!(id, "EV%201");
            [action.as_str(), p["status"].as_str().unwrap_or(""), p["meterValue"][0]["sampledValue"][0]["context"].as_str().unwrap_or("")].concat()
        }).collect();
        assert_eq!(calls, [
            "BootNotification", "StatusNotificationAvailable", "StatusNotificationAvailable", "Authorize",
            "StatusNotificationPreparing", "StartTransaction", "StatusNotificationCharging", "MeterValuesSample.Periodic",
            "StatusNotificationFinishing", "MeterValuesTransaction.End", "StopTransaction", "StatusNotificationAvailable",
        ]);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn measures_a_slow_csms_and_fails_the_threshold() {
        let (report, _) = load(Options { delay_ms: 60, ..Default::default() }, json!({ "thresholds": { "p50": 20 } })).await;
        assert_eq!(report["passed"], false);
        let p50 = report["requests"]["p50"].as_f64().unwrap();
        assert!((55.0..120.0).contains(&p50), "{p50}");
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_dropped_connection_is_reported_and_the_transaction_is_still_stopped() {
        let (report, csms) = load(Options { drop_after: Some(9), ..Default::default() }, json!({
            "chargers": 1, "duration": "5s", "session": { "minutes": 0.02, "meterInterval": 0.2, "pause": 0.1 }
        })).await;
        let errors = report["errors"].to_string();
        assert!(errors.contains("connection dropped"), "{errors}");
        assert!(csms.of("BootNotification").len() > 1);
        let mut open: Vec<i64> = (1..=csms.of("StartTransaction").len() as i64).collect();
        for (_, p) in csms.of("StopTransaction") { open.retain(|id| Some(*id) != p["transactionId"].as_i64()); }
        assert!(open.is_empty(), "{open:?}");
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn refused_cards_and_errors_count_as_failed_sessions() {
        let (report, _) = load(Options { refuse_cards: true, ..Default::default() }, json!({})).await;
        assert_eq!(report["sessions"]["completed"], 0);
        assert!(report["sessions"]["failed"].as_u64().unwrap() >= 5);
        assert!(report["errors"].to_string().contains("card refused"));
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn never_passes_without_a_csms() {
        let (report, _) = load(Options::default(), json!({ "csmsUrl": "ws://127.0.0.1:1", "chargers": 1, "duration": "300ms" })).await;
        assert_eq!((&report["passed"], &report["errorRate"]), (&json!(false), &json!(1.0)));
    }
}
