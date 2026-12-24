//! One charger: the same messages in the same order as the simulator of the npm package.

use crate::{config::{ChargerConfig, Session}, connection::{self, Socket}, metrics::Metrics};
use futures_util::{SinkExt, StreamExt};
use serde::Deserialize;
use serde_json::{json, value::RawValue, Value};
use std::{
    collections::{HashMap, VecDeque},
    net::{IpAddr, SocketAddr},
    pin::pin,
    sync::atomic::{AtomicUsize, Ordering::Relaxed},
    time::{Duration, SystemTime},
};
use tokio::time::{sleep_until, timeout_at, Instant};
use tokio_tungstenite::{tungstenite::Message, Connector as Tls};

const REQUEST_TIMEOUT: Duration = Duration::from_secs(30);
const AFTER_FAILURE: Duration = Duration::from_secs(1);
const DEFAULT_TAG: &str = "LOCALTAG";

/// What all chargers have in common.
pub struct Shared {
    pub session: Session,
    pub url: String,
    pub addresses: HashMap<String, Vec<SocketAddr>>,
    pub local_addresses: Vec<IpAddr>,
    pub tls: Tls,
    pub metrics: Metrics,
    pub next_tag: AtomicUsize,
    /// No new sessions from here on, and nothing sent later is measured.
    pub end: Instant,
    /// The latest moment to stop the last sessions.
    pub finish: Instant,
}

enum Phase {
    Idle { until: Instant },
    Starting,
    Charging { transaction: i64, stop_at: Instant, meter_at: Instant },
    Stopping { transaction: i64, meter_stop: i64, problem: Option<&'static str> },
}

struct Connector { phase: Phase, wh: f64, since: Instant, meter_waiting: bool, tag: usize }

#[derive(Clone, Copy)]
enum Step { Boot, Heartbeat, Authorize, Status(&'static str), Start, Meter, LastMeter, Stop }

impl Step {
    fn action(self) -> &'static str {
        match self {
            Step::Boot => "BootNotification", Step::Heartbeat => "Heartbeat", Step::Authorize => "Authorize",
            Step::Status(_) => "StatusNotification", Step::Start => "StartTransaction",
            Step::Meter | Step::LastMeter => "MeterValues", Step::Stop => "StopTransaction",
        }
    }
}

/// Connector 0 is the charger itself.
type Request = (usize, Step);

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
struct Answer { status: String, interval: u64, transaction_id: i64, id_tag_info: TagInfo }
#[derive(Deserialize, Default)]
#[serde(default)]
struct TagInfo { status: String }

struct Charger<'a> {
    config: ChargerConfig,
    shared: &'a Shared,
    connectors: Vec<Connector>,
    queue: VecDeque<Request>,
    waiting: Option<(u32, Request, Instant)>,
    last_id: u32,
    booted: bool,
    boot_at: Option<Instant>,
    heartbeat: Option<(Instant, Duration)>,
    /// None once the first connection has been counted.
    connecting_since: Option<Instant>,
}

fn now_text() -> String { humantime::format_rfc3339_millis(SystemTime::now()).to_string() }

fn seconds(value: f64) -> Duration { Duration::from_secs_f64(value) }

pub async fn run(index: usize, config: ChargerConfig, shared: &Shared) {
    let now = Instant::now();
    let connectors = (0..config.connectors).map(|_| Connector {
        phase: Phase::Idle { until: now }, wh: fastrand::u32(1_000..100_000).into(), since: now, meter_waiting: false,
        tag: shared.next_tag.fetch_add(1, Relaxed),
    }).collect();
    let mut charger = Charger {
        config, shared, connectors, queue: VecDeque::new(), waiting: None, last_id: 0,
        booted: false, boot_at: None, heartbeat: None, connecting_since: Some(now),
    };
    let local = (!shared.local_addresses.is_empty()).then(|| shared.local_addresses[index % shared.local_addresses.len()]);
    let mut attempt = 0;
    loop {
        // After the end, only come back to stop what is still charging
        let until = if charger.has_transaction() { shared.finish } else { shared.end };
        let url = charger.config.url.as_deref().unwrap_or(&shared.url);
        // Boxed: connecting takes much more memory than being connected
        let opening = Box::pin(connection::open(&charger.config, url, &shared.addresses[url], local, &shared.tls));
        let opened = timeout_at(until, opening).await;
        match opened {
            Err(_) => break,
            Ok(Err(problem)) => charger.connection_failed(&problem),
            Ok(Ok(mut socket)) => {
                shared.metrics.online();
                let result = charger.talk(&mut socket).await;
                shared.metrics.offline();
                match result {
                    Ok(()) => { let _ = tokio::time::timeout(AFTER_FAILURE, socket.close(None)).await; return; }
                    Err(problem) => charger.dropped(&problem),
                }
                if charger.booted { attempt = 0; }
            }
        }
        // 1, 2, 4 ... 32 s, spread so that not everybody comes back at once
        let wait = seconds(f64::from(1u32 << attempt.min(5)) * (0.5 + fastrand::f64()));
        attempt += 1;
        let again = Instant::now() + wait;
        if again >= if charger.has_transaction() { shared.finish } else { shared.end } { break; }
        sleep_until(again).await;
    }
    if charger.connecting_since.is_some() { charger.connection_failed("no connection before the end of the test"); }
}

impl Charger<'_> {
    fn has_transaction(&self) -> bool {
        self.connectors.iter().any(|c| matches!(c.phase, Phase::Charging { .. } | Phase::Stopping { .. }))
    }

    fn connection_failed(&mut self, problem: &str) {
        match self.connecting_since.take() {
            Some(start) => self.shared.metrics.connection(start.elapsed().as_secs_f64() * 1e3, Some(problem)),
            None if Instant::now() < self.shared.end => self.shared.metrics.error(format!("connect again: {problem}")),
            None => {}
        }
    }

    fn dropped(&mut self, problem: &str) {
        if !self.booted { self.connection_failed(problem); }
        else if Instant::now() < self.shared.end { self.shared.metrics.error(format!("connection dropped: {problem}")); }
        self.measured(Some("connection lost before the answer"));
        self.queue.clear();
        let until = Instant::now() + AFTER_FAILURE;
        for connector in &mut self.connectors {
            connector.meter_waiting = false;
            // A charging car goes on; a session that was starting has failed
            if matches!(connector.phase, Phase::Starting) {
                connector.phase = Phase::Idle { until };
                self.shared.metrics.session(Some("not started: connection lost"));
            }
        }
    }

    /// Ends the current request and counts it, if it was sent before the end of the test.
    fn measured(&mut self, problem: Option<&str>) -> Option<Request> {
        let (_, request, sent) = self.waiting.take()?;
        if sent < self.shared.end { self.shared.metrics.request(request.1.action(), sent.elapsed().as_secs_f64() * 1e3, problem); }
        Some(request)
    }

    /// Until everything is done (Ok) or the connection drops (Err).
    async fn talk(&mut self, socket: &mut Socket) -> Result<(), String> {
        self.booted = false;
        self.heartbeat = None;
        self.boot_at = None;
        self.queue.push_back((0, Step::Boot));
        // One timer for everything. It may go off too early, but setting it again for every message costs more.
        let mut timer = pin!(sleep_until(Instant::now()));
        loop {
            let now = Instant::now();
            let next = self.plan(now);
            if next < timer.deadline() || timer.deadline() <= now { timer.as_mut().reset(next); }
            if self.waiting.is_none() {
                if let Some(request) = self.queue.pop_front() {
                    self.last_id += 1;
                    let frame = format!("[2,\"{}\",\"{}\",{}]", self.last_id, request.1.action(), self.payload(request));
                    self.waiting = Some((self.last_id, request, Instant::now()));
                    timeout_at(now + REQUEST_TIMEOUT, socket.send(Message::text(frame))).await
                        .map_err(|_| "the CSMS does not read".to_string())?.map_err(|e| e.to_string())?;
                    continue;
                }
                let done = if self.booted { self.connectors.iter().all(|c| matches!(c.phase, Phase::Idle { .. })) } else { !self.has_transaction() };
                if now >= self.shared.end && done { return Ok(()); }
            }
            tokio::select! {
                biased;
                message = socket.next() => match message {
                    Some(Ok(Message::Text(text))) => {
                        if let Some(answer) = self.receive(&text) {
                            socket.send(Message::text(answer)).await.map_err(|e| e.to_string())?;
                        }
                    }
                    Some(Ok(Message::Close(_))) | None => return Err("closed by the CSMS".into()),
                    Some(Ok(_)) => {}
                    Some(Err(error)) => return Err(error.to_string()),
                },
                () = timer.as_mut() => {
                    if self.waiting.is_some_and(|(_, _, sent)| sent.elapsed() >= REQUEST_TIMEOUT) {
                        if let Some(request) = self.measured(Some("no answer in time")) { self.answered(request, None); }
                    }
                }
            }
        }
    }

    /// Queues what is due, and returns when to look again.
    fn plan(&mut self, now: Instant) -> Instant {
        let end = self.shared.end;
        let mut next = if now < end { end } else { now + REQUEST_TIMEOUT };
        if let Some((_, _, sent)) = self.waiting { next = next.min(sent + REQUEST_TIMEOUT); }
        if let Some(at) = self.boot_at {
            if now >= at { self.boot_at = None; self.queue.push_back((0, Step::Boot)); } else { next = next.min(at); }
        }
        if !self.booted { return next; }
        if let Some((at, interval)) = &mut self.heartbeat {
            if now >= *at && now < end { *at = now + *interval; self.queue.push_back((0, Step::Heartbeat)); }
            if now < end { next = next.min(*at); }
        }
        for (i, connector) in self.connectors.iter_mut().enumerate() {
            let id = i + 1;
            match &mut connector.phase {
                Phase::Idle { until } if now < end => {
                    if now >= *until {
                        connector.phase = Phase::Starting;
                        self.queue.push_back((id, Step::Authorize));
                    } else { next = next.min(*until); }
                }
                Phase::Charging { transaction, stop_at, meter_at } => {
                    if now >= (*stop_at).min(end) {
                        let transaction = *transaction;
                        connector.wh += self.config.watts * (now - connector.since).as_secs_f64() / 3600.0;
                        connector.phase = Phase::Stopping { transaction, meter_stop: connector.wh as i64, problem: None };
                        self.queue.extend([Step::Status("Finishing"), Step::LastMeter, Step::Stop].map(|step| (id, step)));
                        continue;
                    }
                    if now >= *meter_at {
                        *meter_at = now + seconds(self.shared.session.meter_interval);
                        // A slow CSMS gets the newest value later, not a growing pile
                        if !connector.meter_waiting { connector.meter_waiting = true; self.queue.push_back((id, Step::Meter)); }
                    }
                    next = next.min(*meter_at).min(*stop_at);
                }
                _ => {}
            }
        }
        next
    }

    fn payload(&self, (id, step): Request) -> String {
        let time = now_text();
        if id == 0 {
            return match step {
                Step::Boot => {
                    let boot = &self.config.boot;
                    let or = |value: &Option<String>, other: &str| value.clone().unwrap_or_else(|| other.to_string());
                    json!({
                        "chargeBoxSerialNumber": or(&boot.charge_box_serial_number, &self.config.id),
                        "chargePointModel": or(&boot.charge_point_model, "GenericModel"),
                        "chargePointSerialNumber": or(&boot.charge_point_serial_number, &self.config.id),
                        "chargePointVendor": or(&boot.charge_point_vendor, "GenericVendor"),
                        "firmwareVersion": or(&boot.firmware_version, "1.0.0"),
                    }).to_string()
                }
                Step::Status(status) => format!(r#"{{"connectorId":0,"errorCode":"NoError","status":"{status}","timestamp":"{time}"}}"#),
                _ => "{}".into(),
            };
        }
        let connector = &self.connectors[id - 1];
        let tags = &self.shared.session.id_tags;
        let tag = || Value::from(if tags.is_empty() { DEFAULT_TAG } else { &tags[connector.tag % tags.len()] });
        let transaction = match connector.phase {
            Phase::Charging { transaction, .. } | Phase::Stopping { transaction, .. } => transaction,
            _ => 0,
        };
        match step {
            Step::Authorize => format!(r#"{{"idTag":{}}}"#, tag()),
            Step::Status(status) => format!(r#"{{"connectorId":{id},"errorCode":"NoError","status":"{status}","timestamp":"{time}"}}"#),
            Step::Start => format!(r#"{{"connectorId":{id},"idTag":{},"meterStart":{},"timestamp":"{time}"}}"#, tag(), connector.wh as i64),
            Step::Meter | Step::LastMeter => {
                let (wh, context) = match connector.phase {
                    Phase::Stopping { meter_stop, .. } => (meter_stop as f64, "Transaction.End"),
                    _ => (connector.wh + self.config.watts * connector.since.elapsed().as_secs_f64() / 3600.0, "Sample.Periodic"),
                };
                format!(r#"{{"connectorId":{id},"transactionId":{transaction},"meterValue":[{{"timestamp":"{time}","sampledValue":[{{"value":"{:.3}","location":"Outlet","unit":"kWh","context":"{context}","measurand":"Energy.Active.Import.Register"}}]}}]}}"#, wh / 1000.0)
            }
            Step::Stop => {
                let (meter, reason) = match connector.phase {
                    Phase::Stopping { meter_stop, problem, .. } => (meter_stop, if problem.is_some() { "DeAuthorized" } else { "Local" }),
                    _ => (connector.wh as i64, "Local"),
                };
                format!(r#"{{"transactionId":{transaction},"idTag":{},"meterStop":{meter},"timestamp":"{time}","reason":"{reason}"}}"#, tag())
            }
            Step::Boot | Step::Heartbeat => "{}".into(),
        }
    }

    /// Handles a frame. Returns the answer when the CSMS asked something.
    fn receive(&mut self, text: &str) -> Option<String> {
        let frame: Vec<&RawValue> = serde_json::from_str(text).ok()?;
        let (kind, id) = (frame.first()?.get(), frame.get(1)?.get());
        if kind == "2" { return Some(answer_to(id, frame.get(2)?.get().trim_matches('"'))); }
        let expected = self.waiting?.0;
        if id.trim_matches('"') != expected.to_string() { return None; } // an answer after its timeout
        if kind == "3" {
            // Only a few answers matter, and most of the traffic is not one of them
            let answer = match self.waiting?.1.1 {
                Step::Boot | Step::Authorize | Step::Start => match serde_json::from_str(frame.get(2)?.get()) {
                    Ok(answer) => answer,
                    Err(_) => {
                        let request = self.measured(Some("the CSMS sent an answer that is not OCPP 1.6"))?;
                        self.answered(request, None);
                        return None;
                    }
                },
                _ => Answer::default(),
            };
            let request = self.measured(None)?;
            self.answered(request, Some(answer));
        } else {
            let request = self.measured(Some("the CSMS answered with an error"))?;
            self.answered(request, None);
        }
        None
    }

    /// The next step after an answer, or after none at all.
    fn answered(&mut self, (id, step): Request, answer: Option<Answer>) {
        let now = Instant::now();
        if let Step::Boot = step { return self.boot_answered(now, answer.unwrap_or_default()); }
        if id == 0 { return; }
        let metrics = &self.shared.metrics;
        let connector = &mut self.connectors[id - 1];
        let failed = Phase::Idle { until: now + AFTER_FAILURE };
        match (step, answer) {
            (Step::Meter, _) => connector.meter_waiting = false,
            (Step::Authorize, answer) => match answer {
                Some(answer) if answer.id_tag_info.status == "Accepted" =>
                    self.queue.extend([(id, Step::Status("Preparing")), (id, Step::Start)]),
                answer => {
                    metrics.session(Some(if answer.is_some() { "not started: card refused" } else { "not started: Authorize failed" }));
                    connector.phase = failed;
                }
            },
            (Step::Start, None) => {
                metrics.session(Some("not started: StartTransaction failed"));
                connector.phase = failed;
                self.queue.push_back((id, Step::Status("Available")));
            }
            (Step::Start, Some(answer)) => {
                let transaction = answer.transaction_id;
                connector.since = now;
                if answer.id_tag_info.status == "Accepted" {
                    connector.phase = Phase::Charging {
                        transaction, stop_at: now + seconds(self.shared.session.minutes * 60.0),
                        meter_at: now + seconds(self.shared.session.meter_interval),
                    };
                    self.queue.push_back((id, Step::Status("Charging")));
                } else {
                    // The transaction exists in the CSMS, so it has to be stopped as well
                    connector.phase = Phase::Stopping { transaction, meter_stop: connector.wh as i64, problem: Some("card refused by StartTransaction") };
                    self.queue.push_back((id, Step::Stop));
                }
            }
            (Step::Stop, answer) => {
                let problem = match connector.phase { Phase::Stopping { problem, .. } => problem, _ => None };
                metrics.session(problem.or(if answer.is_none() { Some("StopTransaction failed") } else { None }));
                let pause = seconds(self.shared.session.pause * (0.5 + fastrand::f64()));
                connector.phase = if problem.is_some() || answer.is_none() { failed } else { Phase::Idle { until: now + pause } };
                self.queue.push_back((id, Step::Status("Available")));
            }
            _ => {}
        }
    }

    fn boot_answered(&mut self, now: Instant, answer: Answer) {
        if answer.status != "Accepted" {
            if self.connecting_since.is_some() { self.connection_failed("BootNotification was not accepted"); }
            self.boot_at = Some(now + Duration::from_secs(if answer.interval == 0 { 30 } else { answer.interval }));
            return;
        }
        if let Some(start) = self.connecting_since.take() { self.shared.metrics.connection(start.elapsed().as_secs_f64() * 1e3, None); }
        self.booted = true;
        self.heartbeat = (answer.interval > 0).then(|| {
            let interval = Duration::from_secs(answer.interval);
            (now + interval, interval)
        });
        self.queue.push_back((0, Step::Status("Available")));
        for (i, connector) in self.connectors.iter().enumerate() {
            let id = i + 1;
            match connector.phase {
                Phase::Charging { .. } => self.queue.push_back((id, Step::Status("Charging"))),
                Phase::Stopping { .. } => self.queue.extend([(id, Step::Status("Finishing")), (id, Step::Stop)]),
                _ => self.queue.push_back((id, Step::Status("Available"))),
            }
        }
    }
}

/// These chargers only follow their own sessions, so they refuse what they do not do.
fn answer_to(id: &str, action: &str) -> String {
    let payload = match action {
        "RemoteStartTransaction" | "RemoteStopTransaction" | "Reset" | "ChangeAvailability" | "ClearCache" | "ReserveNow"
            | "CancelReservation" | "GetCompositeSchedule" => r#"{"status":"Rejected"}"#,
        "ChangeConfiguration" | "UnlockConnector" | "SendLocalList" | "SetChargingProfile" => r#"{"status":"NotSupported"}"#,
        "TriggerMessage" => r#"{"status":"NotImplemented"}"#,
        "ClearChargingProfile" => r#"{"status":"Unknown"}"#,
        "DataTransfer" => r#"{"status":"UnknownVendorId"}"#,
        "GetLocalListVersion" => r#"{"listVersion":-1}"#,
        "GetConfiguration" => r#"{"configurationKey":[]}"#,
        "GetDiagnostics" | "UpdateFirmware" => "{}",
        _ => return format!(r#"[4,{id},"NotImplemented","",{{}}]"#),
    };
    format!("[3,{id},{payload}]")
}
