//! Load generator for OCPP 1.6 central systems. Only for test environments that are meant for this.

mod charger;
mod config;
mod connection;
mod metrics;
mod websocket;

use charger::Shared;
use config::Config;
use metrics::{Metrics, Report};
use std::{collections::HashMap, path::Path, process::ExitCode, sync::{atomic::AtomicUsize, Arc}, time::Duration};
use tokio::{runtime::Builder, task::JoinSet, time::{sleep, sleep_until, timeout_at, Instant}};

const FINISH: Duration = Duration::from_secs(15);
/// Above this, finding a free port takes the operating system so long that it slows down the test.
const CHARGERS_PER_ADDRESS: usize = 14_000;
const USAGE: &str = "Usage: ocpp-load <load-test.json, or - to read it from stdin> [--json] [--threads=<number>]\n\n--json     print the report as JSON\n--threads  how many processor cores to use, instead of what the test seems to need";

/// Requests per second for one thread. A 13th generation i7 needs about 40% of a core for this.
const REQUESTS_PER_THREAD: f64 = 20_000.0;
/// The same for new connections per second, which take much more work with wss://.
const SECURE_CONNECTIONS_PER_THREAD: f64 = 200.0;

/// Few threads that are busy take much less processor time than many that are not.
fn threads_needed(config: &Config) -> usize {
    let connectors: f64 = config.chargers.iter().map(|c| f64::from(c.connectors)).sum();
    let session = &config.session;
    let requests = connectors * (1.0 / session.meter_interval + 8.0 / (session.minutes * 60.0 + session.pause));
    let secure = config.chargers.iter().any(|c| c.url.as_ref().unwrap_or(&config.url).starts_with("wss:"));
    // Chargers that come back all at once do not have to be served at once
    let returning = config.events.iter().map(|e| e.count as f64 / (e.spread.as_secs_f64() + 10.0)).fold(0.0, f64::max);
    let connecting = if secure { config.ramp_up.max(returning) / SECURE_CONNECTIONS_PER_THREAD } else { 0.0 };
    let available = std::thread::available_parallelism().map_or(1, usize::from);
    ((requests / REQUESTS_PER_THREAD).max(connecting).ceil() as usize).clamp(1, available)
}

/// Measures how far this program falls behind.
async fn watch(shared: Arc<Shared>) {
    while Instant::now() < shared.end {
        let before = Instant::now();
        sleep(Duration::from_millis(20)).await;
        shared.metrics.delay((before.elapsed().as_secs_f64() * 1e3 - 20.0).max(0.0));
    }
}

async fn progress(shared: Arc<Shared>, begin: Instant, total: usize) {
    loop {
        sleep(Duration::from_secs(5)).await;
        eprintln!("{:>5} s  {} of {total} connected", begin.elapsed().as_secs(), shared.metrics.connected_now());
    }
}

async fn run(config: Config) -> Result<Report, String> {
    let total = config.chargers.len();
    let mut targets = HashMap::new();
    for url in config.chargers.iter().map(|c| c.url.as_ref().unwrap_or(&config.url)) {
        if !targets.contains_key(url) { targets.insert(url.clone(), connection::resolve(url).await?); }
    }
    let per_address = total / config.local_addresses.len().max(1);
    if per_address > CHARGERS_PER_ADDRESS {
        eprintln!("Warning: {per_address} chargers per IP address of this computer. Above {CHARGERS_PER_ADDRESS} the network ports run out: use more localAddresses.");
    }
    let begin = Instant::now();
    let after = |chargers: usize| begin + Duration::from_secs_f64(chargers as f64 / config.ramp_up);
    let started = after(total - 1);
    let end = started + config.duration;
    let shared = Arc::new(Shared {
        session: config.session, url: config.url, targets, local_addresses: config.local_addresses,
        tls: connection::tls()?, metrics: Metrics::default(), next_tag: AtomicUsize::new(0),
        events: config.events, started, end, finish: end + FINISH,
    });
    tokio::spawn(watch(shared.clone()));
    let progress = tokio::spawn(progress(shared.clone(), begin, total));

    let mut running = JoinSet::new();
    for (i, charger) in config.chargers.into_iter().enumerate() {
        sleep_until(after(i)).await;
        let shared = shared.clone();
        running.spawn(async move { charger::run(i, charger, &shared).await });
    }
    // Leave no open transactions behind in the CSMS
    let _ = timeout_at(shared.finish + Duration::from_secs(1), async { while running.join_next().await.is_some() {} }).await;
    progress.abort();
    Ok(shared.metrics.report(total, (end - begin).as_secs_f64(), &shared.events, &config.thresholds))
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
    let (mut json, mut threads, mut file) = (false, None, None);
    for arg in &args {
        match arg.strip_prefix("--threads=").map(str::parse) {
            Some(Ok(number)) if number > 0 => threads = Some(number),
            None if arg == "--json" => json = true,
            None if (arg == "-" || !arg.starts_with('-')) && file.is_none() => file = Some(arg),
            _ => return Err(USAGE.into()),
        }
    }
    let file = file.ok_or(USAGE)?;
    let path = Path::new(file.as_str());
    let text = if file == "-" { std::io::read_to_string(std::io::stdin()) } else { std::fs::read_to_string(path) }
        .map_err(|e| format!("Cannot read {file}: {e}"))?;
    let config = config::parse(&text, path.parent().unwrap_or(Path::new(".")))?;
    allow_open_files(config.chargers.len() as u64 + 64)?;
    let threads = threads.unwrap_or_else(|| threads_needed(&config));
    let report = Builder::new_multi_thread().worker_threads(threads).enable_all().build().map_err(|e| e.to_string())?.block_on(run(config))?;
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

    #[test]
    fn uses_more_threads_only_for_more_work() {
        let threads = |chargers: usize, url: &str| {
            let test = json!({ "chargers": chargers, "csmsUrl": url, "duration": "1m", "rampUp": 400, "session": { "minutes": 1 } });
            threads_needed(&config::parse(&test.to_string(), Path::new(".")).unwrap())
        };
        let available = std::thread::available_parallelism().unwrap().get();
        assert_eq!(threads(10_000, "ws://csms"), 1);
        assert_eq!(threads(100_000, "ws://csms"), 2.min(available));
        assert_eq!(threads(1, "wss://csms"), 2.min(available));
    }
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
        assert_eq!(csms.of("BootNotification").len(), 1); // OCPP-J: not again after losing only the connection
        let mut open: Vec<i64> = (1..=csms.of("StartTransaction").len() as i64).collect();
        for (_, p) in csms.of("StopTransaction") { open.retain(|id| Some(*id) != p["transactionId"].as_i64()); }
        assert!(open.is_empty(), "{open:?}");
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn events_take_chargers_away_and_measure_their_return() {
        for (kind, reasons) in [("networkLoss", vec!["Local"]), ("powerLoss", vec!["Local", "PowerLoss"]), ("reboot", vec!["Local", "Reboot"])] {
            let (report, csms) = load(Options { delay_ms: 20, ..Default::default() }, json!({
                "chargers": 10, "duration": "2500ms", "session": { "minutes": 1, "meterInterval": 0.1 },
                "events": [{ "at": "600ms", "type": kind, "share": 0.4, "for": "300ms" }], "thresholds": { "errors": 0, "recovery": 280 }
            })).await;
            assert_eq!((&report["passed"], &report["errors"], &report["sessions"]["failed"]), (&json!(true), &json!([]), &json!(0)), "{report:#}");
            let event = &report["events"][0];
            assert_eq!((&event["type"], &event["at"], &event["recovery"]["count"], &event["recovery"]["failed"]), (&json!(kind), &json!("600ms"), &json!(4), &json!(0)));
            if kind != "networkLoss" { assert!(event["recovery"]["p50"].as_f64() > Some(18.0), "{event}"); }
            assert_eq!(csms.of("BootNotification").len(), if kind == "networkLoss" { 10 } else { 14 });
            let (starts, stops) = (csms.of("StartTransaction"), csms.of("StopTransaction"));
            assert_eq!((starts.len(), stops.len()), if kind == "networkLoss" { (10, 10) } else { (14, 14) }, "{kind}");
            let mut found: Vec<&str> = stops.iter().map(|(_, p)| p["reason"].as_str().unwrap()).collect();
            found.sort_unstable();
            found.dedup();
            assert_eq!(found, reasons);
        }
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn reports_chargers_that_come_back_too_late() {
        let (report, _) = load(Options { delay_ms: 60, ..Default::default() }, json!({
            "chargers": 3, "duration": "4s", "thresholds": { "recovery": 30 },
            "events": [{ "at": "200ms", "type": "reboot", "for": "10ms" }, { "at": "3900ms", "type": "powerLoss", "for": "90ms" }]
        })).await;
        let exceeded = report["exceeded"].to_string();
        assert!(exceeded.contains("recovery from the reboot at 200ms took"), "{exceeded}");
        assert!(exceeded.contains("3 of 3 chargers did not come back after the powerLoss at 3900ms"), "{exceeded}");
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
