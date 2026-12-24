//! One charger: the same messages in the same order as the simulator of the npm package.

use crate::{config::{ChargerConfig, Event, EventKind, Session}, connection::{self, Socket, Target, Tls}, metrics::Metrics};
use serde::{de::{IgnoredAny, SeqAccess, Visitor}, Deserialize, Deserializer};
use serde_json::{json, value::RawValue};
use std::{
    collections::{HashMap, VecDeque},
    fmt,
    io::Write,
    net::IpAddr,
    pin::pin,
    sync::atomic::{AtomicUsize, Ordering::Relaxed},
    time::{Duration, SystemTime},
};
use tokio::time::{sleep_until, timeout_at, Instant};

const REQUEST_TIMEOUT: Duration = Duration::from_secs(30);
const AFTER_FAILURE: Duration = Duration::from_secs(1);
const DEFAULT_TAG: &str = "LOCALTAG";

/// What all chargers have in common.
pub struct Shared {
    pub session: Session,
    pub url: String,
    pub targets: HashMap<String, Target>,
    pub local_addresses: Vec<IpAddr>,
    pub tls: Tls,
    pub metrics: Metrics,
    pub next_tag: AtomicUsize,
    pub events: Vec<Event>,
    /// When all chargers have started. The events count from here.
    pub started: Instant,
    /// No new sessions from here on, and nothing sent later is measured.
    pub end: Instant,
    /// The latest moment to stop the last sessions.
    pub finish: Instant,
}

enum Phase {
    Idle { until: Instant },
    Starting,
    Charging { transaction: i64, stop_at: Instant, meter_at: Instant },
    Stopping { transaction: i64, meter_stop: i64, ending: Ending },
}

/// Why a transaction stops. Only the first counts as a completed session, and an event is nobody's fault.
#[derive(Clone, Copy, PartialEq)]
enum Ending { Finished, Refused, PowerLoss, Reboot }

impl Ending {
    fn reason(self) -> &'static str {
        match self { Ending::Finished => "Local", Ending::Refused => "DeAuthorized", Ending::PowerLoss => "PowerLoss", Ending::Reboot => "Reboot" }
    }
    fn is_cut_off(self) -> bool { matches!(self, Ending::PowerLoss | Ending::Reboot) }
}

/// How a conversation with the CSMS ends, other than by a problem.
enum Leaving { Done, Cut, Restarting }

struct Connector { phase: Phase, wh: f64, since: Instant, meter_waiting: bool, tag: usize, reported: &'static str }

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
    /// The CSMS accepted it since its last start, so after losing only the connection it does not boot again.
    accepted: bool,
    /// Accepted, and connected.
    booted: bool,
    boot_at: Option<Instant>,
    heartbeat: Option<(Instant, Duration)>,
    /// None once the first connection has been counted.
    connecting_since: Option<Instant>,
    index: usize,
    next_event: usize,
    /// The event it is stopping its transactions for.
    rebooting: Option<usize>,
    /// The event it has to come back from, and from when on it may.
    outage: Option<(usize, Instant)>,
}

/// Without a list on the heap, as this is read for every message.
#[derive(Default)]
struct Frame<'a>([Option<&'a RawValue>; 4]);

impl<'de: 'a, 'a> Deserialize<'de> for Frame<'a> {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct Parts;
        impl<'de> Visitor<'de> for Parts {
            type Value = Frame<'de>;
            fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result { f.write_str("an OCPP message") }
            fn visit_seq<A: SeqAccess<'de>>(self, mut items: A) -> Result<Self::Value, A::Error> {
                let mut frame = Frame::default();
                for part in &mut frame.0 { *part = items.next_element()?; if part.is_none() { return Ok(frame); } }
                while items.next_element::<IgnoredAny>()?.is_some() {}
                Ok(frame)
            }
        }
        deserializer.deserialize_seq(Parts)
    }
}

fn seconds(value: f64) -> Duration { Duration::from_secs_f64(value) }

pub async fn run(index: usize, config: ChargerConfig, shared: &Shared) {
    let now = Instant::now();
    let connectors = (0..config.connectors).map(|_| Connector {
        phase: Phase::Idle { until: now }, wh: fastrand::u32(1_000..100_000).into(), since: now, meter_waiting: false, reported: "",
        tag: shared.next_tag.fetch_add(1, Relaxed),
    }).collect();
    let mut charger = Charger {
        config, shared, connectors, queue: VecDeque::new(), waiting: None, last_id: 0,
        accepted: false, booted: false, boot_at: None, heartbeat: None, connecting_since: Some(now),
        index, next_event: 0, rebooting: None, outage: None,
    };
    let local = (!shared.local_addresses.is_empty()).then(|| shared.local_addresses[index % shared.local_addresses.len()]);
    let mut attempt = 0;
    loop {
        if let Some(event) = charger.due_event(Instant::now()) {
            charger.cut_off(event);
            attempt = 0;
        }
        if let Some((_, back)) = charger.outage { sleep_until(back).await; }
        // After the end, only come back to stop what is still charging
        let until = if charger.has_transaction() { shared.finish } else { shared.end };
        let url = charger.config.url.as_deref().unwrap_or(&shared.url);
        // Boxed: connecting takes much more memory than being connected
        let opening = Box::pin(connection::open(&charger.config, &shared.targets[url], local, &shared.tls));
        let opened = timeout_at(until, opening).await;
        match opened {
            Err(_) => break,
            Ok(Err(problem)) => charger.connection_failed(&problem),
            Ok(Ok(mut socket)) => {
                shared.metrics.online();
                let result = charger.talk(&mut socket).await;
                shared.metrics.offline();
                match result {
                    Ok(Leaving::Cut) => { connection::cut(socket); attempt = 0; continue; }
                    Ok(leaving) => {
                        let _ = tokio::time::timeout(AFTER_FAILURE, socket.close()).await;
                        if let Leaving::Done = leaving { return; }
                        attempt = 0;
                        continue;
                    }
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

    /// The event that starts now for this charger, if any.
    fn due_event(&mut self, now: Instant) -> Option<usize> {
        let i = self.coming_event()?;
        if now < self.shared.started + self.shared.events[i].at { return None; }
        self.next_event = i + 1;
        Some(i)
    }

    fn coming_event(&mut self) -> Option<usize> {
        let events = &self.shared.events;
        while !events.get(self.next_event)?.affects(self.index) { self.next_event += 1; }
        Some(self.next_event)
    }

    fn go_away(&mut self, event: usize) {
        let Event { length, spread, .. } = self.shared.events[event];
        self.outage = Some((event, Instant::now() + length + spread.mul_f64(fastrand::f64())));
    }

    /// The connection is gone at once, and whatever was waiting for an answer with it.
    fn cut_off(&mut self, event: usize) {
        let now = Instant::now();
        let ending = match self.shared.events[event].kind {
            EventKind::NetworkLoss => None, EventKind::PowerLoss => Some(Ending::PowerLoss), EventKind::Reboot => Some(Ending::Reboot),
        };
        self.waiting = None;
        self.queue.clear();
        if ending.is_some() { self.accepted = false; }
        for connector in &mut self.connectors {
            connector.meter_waiting = false;
            match (&connector.phase, ending) {
                (Phase::Starting, _) => connector.phase = Phase::Idle { until: now },
                (Phase::Charging { transaction, .. }, Some(ending)) => {
                    let transaction = *transaction;
                    connector.wh += self.config.watts * (now - connector.since).as_secs_f64() / 3600.0;
                    connector.phase = Phase::Stopping { transaction, meter_stop: connector.wh as i64, ending };
                }
                _ => {}
            }
        }
        self.go_away(event);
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
        if let Some(event) = self.rebooting.take() { return self.cut_off(event); }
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
    async fn talk(&mut self, socket: &mut Socket) -> Result<Leaving, String> {
        self.booted = false;
        self.boot_at = None;
        if self.accepted { self.online(Instant::now()); } else { self.heartbeat = None; self.queue.push_back((0, Step::Boot)); }
        // One timer for everything. It may go off too early, but setting it again for every message costs more.
        let mut timer = pin!(sleep_until(Instant::now()));
        let mut answers = Vec::new();
        loop {
            let now = Instant::now();
            if self.rebooting.is_none() {
                if let Some(event) = self.due_event(now) {
                    if self.shared.events[event].kind != EventKind::Reboot || !self.booted {
                        self.cut_off(event);
                        return Ok(Leaving::Cut);
                    }
                    self.rebooting = Some(event);
                }
            }
            let next = self.plan(now);
            if next < timer.deadline() || timer.deadline() <= now { timer.as_mut().reset(next); }
            if self.waiting.is_none() {
                if let Some(request) = self.queue.pop_front() {
                    self.last_id += 1;
                    self.waiting = Some((self.last_id, request, now));
                    let write = |out: &mut Vec<u8>| self.write(self.last_id, request, out);
                    timeout_at(now + REQUEST_TIMEOUT, socket.send(write)).await
                        .map_err(|_| "the CSMS does not read".to_string())?.map_err(|e| e.to_string())?;
                }
            }
            if self.waiting.is_none() {
                if let Some(event) = self.rebooting.filter(|_| !self.has_transaction()) {
                    self.rebooting = None;
                    self.accepted = false;
                    self.go_away(event);
                    return Ok(Leaving::Restarting);
                }
                let done = if self.booted { self.connectors.iter().all(|c| matches!(c.phase, Phase::Idle { .. })) } else { !self.has_transaction() };
                if now >= self.shared.end && done { return Ok(Leaving::Done); }
            }
            tokio::select! {
                biased;
                received = socket.receive(|text| if let Some(answer) = self.receive(text) { answers.push(answer); }) => {
                    received.map_err(|e| e.to_string())?;
                    for answer in answers.drain(..) {
                        socket.send(|out| out.extend_from_slice(answer.as_bytes())).await.map_err(|e| e.to_string())?;
                    }
                }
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
        if let Some(i) = self.coming_event() { next = next.min((self.shared.started + self.shared.events[i].at).max(now)); }
        if !self.booted { return next; }
        if let Some((at, interval)) = &mut self.heartbeat {
            if now >= *at && now < end { *at = now + *interval; self.queue.push_back((0, Step::Heartbeat)); }
            if now < end { next = next.min(*at); }
        }
        for (i, connector) in self.connectors.iter_mut().enumerate() {
            let id = i + 1;
            match &mut connector.phase {
                Phase::Idle { until } if now < end && self.rebooting.is_none() => {
                    if now >= *until {
                        connector.phase = Phase::Starting;
                        self.queue.push_back((id, Step::Authorize));
                    } else { next = next.min(*until); }
                }
                Phase::Charging { transaction, stop_at, meter_at } => {
                    if now >= (*stop_at).min(end) || self.rebooting.is_some() {
                        let transaction = *transaction;
                        connector.wh += self.config.watts * (now - connector.since).as_secs_f64() / 3600.0;
                        connector.phase = Phase::Stopping { transaction, meter_stop: connector.wh as i64, ending: if self.rebooting.is_some() { Ending::Reboot } else { Ending::Finished } };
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

    /// Adds the message for a request to `out`.
    fn write(&self, message_id: u32, (id, step): Request, out: &mut Vec<u8>) {
        let _ = write!(out, "[2,\"{message_id}\",\"{}\",", step.action());
        // Writing to memory cannot fail
        let _ = self.write_payload(id, step, out);
        out.push(b']');
    }

    fn write_payload(&self, id: usize, step: Step, out: &mut Vec<u8>) -> std::io::Result<()> {
        let time = humantime::format_rfc3339_millis(SystemTime::now());
        let connector = match step {
            Step::Boot => {
                let boot = &self.config.boot;
                let or = |value: &Option<String>, other: &str| value.clone().unwrap_or_else(|| other.to_string());
                return Ok(serde_json::to_writer(out, &json!({
                    "chargeBoxSerialNumber": or(&boot.charge_box_serial_number, &self.config.id),
                    "chargePointModel": or(&boot.charge_point_model, "GenericModel"),
                    "chargePointSerialNumber": or(&boot.charge_point_serial_number, &self.config.id),
                    "chargePointVendor": or(&boot.charge_point_vendor, "GenericVendor"),
                    "firmwareVersion": or(&boot.firmware_version, "1.0.0"),
                }))?);
            }
            Step::Heartbeat => return out.write_all(b"{}"),
            Step::Status(status) => return write!(out, r#"{{"connectorId":{id},"errorCode":"NoError","status":"{status}","timestamp":"{time}"}}"#),
            _ => &self.connectors[id - 1],
        };
        let tags = &self.shared.session.id_tags;
        let tag = if tags.is_empty() { DEFAULT_TAG } else { &tags[connector.tag % tags.len()] };
        let (transaction, stopped, ending) = match connector.phase {
            Phase::Charging { transaction, .. } => (transaction, None, Ending::Finished),
            Phase::Stopping { transaction, meter_stop, ending } => (transaction, Some(meter_stop), ending),
            _ => (0, None, Ending::Finished),
        };
        match step {
            Step::Authorize => {
                out.write_all(b"{\"idTag\":")?;
                serde_json::to_writer(&mut *out, tag)?;
                out.write_all(b"}")
            }
            Step::Start => {
                write!(out, r#"{{"connectorId":{id},"meterStart":{},"timestamp":"{time}","idTag":"#, connector.wh as i64)?;
                serde_json::to_writer(&mut *out, tag)?;
                out.write_all(b"}")
            }
            Step::Stop => {
                let reason = ending.reason();
                write!(out, r#"{{"transactionId":{transaction},"meterStop":{},"timestamp":"{time}","reason":"{reason}","idTag":"#, stopped.unwrap_or(connector.wh as i64))?;
                serde_json::to_writer(&mut *out, tag)?;
                out.write_all(b"}")
            }
            _ => {
                let (wh, context) = match stopped {
                    Some(wh) => (wh, "Transaction.End"),
                    None => ((connector.wh + self.config.watts * connector.since.elapsed().as_secs_f64() / 3600.0) as i64, "Sample.Periodic"),
                };
                write!(out, r#"{{"connectorId":{id},"transactionId":{transaction},"meterValue":[{{"timestamp":"{time}","sampledValue":[{{"value":"{}.{:03}","location":"Outlet","unit":"kWh","context":"{context}","measurand":"Energy.Active.Import.Register"}}]}}]}}"#, wh / 1000, wh % 1000)
            }
        }
    }

    /// Handles a frame. Returns the answer when the CSMS asked something.
    fn receive(&mut self, text: &str) -> Option<String> {
        let Frame([Some(kind), Some(id), content, _]) = serde_json::from_str(text).ok()? else { return None };
        let (kind, id) = (kind.get(), id.get());
        if kind == "2" { return Some(answer_to(id, content?.get().trim_matches('"'))); }
        let expected = self.waiting?.0;
        if id.trim_matches('"').parse() != Ok(expected) { return None; } // an answer after its timeout
        if kind == "3" {
            // Only a few answers matter, and most of the traffic is not one of them
            let answer = match self.waiting?.1.1 {
                Step::Boot | Step::Authorize | Step::Start => match serde_json::from_str(content?.get()) {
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
        if let (Step::Status(status), true) = (step, answer.is_some()) { self.connectors[id - 1].reported = status; }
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
                    connector.phase = Phase::Stopping { transaction, meter_stop: connector.wh as i64, ending: Ending::Refused };
                    self.queue.push_back((id, Step::Stop));
                }
            }
            (Step::Stop, answer) => {
                let ending = match connector.phase { Phase::Stopping { ending, .. } => ending, _ => Ending::Finished };
                let problem = if ending == Ending::Refused { Some("card refused by StartTransaction") }
                    else if answer.is_none() { Some("StopTransaction failed") } else { None };
                if problem.is_some() || !ending.is_cut_off() { metrics.session(problem); }
                let pause = if ending.is_cut_off() { Duration::ZERO } else { seconds(self.shared.session.pause * (0.5 + fastrand::f64())) };
                connector.phase = if problem.is_some() { failed } else { Phase::Idle { until: now + pause } };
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
        self.heartbeat = (answer.interval > 0).then(|| (now, Duration::from_secs(answer.interval)));
        self.accepted = true;
        for connector in &mut self.connectors { connector.reported = ""; }
        self.queue.push_back((0, Step::Status("Available")));
        self.online(now);
    }

    /// Tells the CSMS what it does not know yet.
    fn online(&mut self, now: Instant) {
        if let Some(start) = self.connecting_since.take() { self.shared.metrics.connection(start.elapsed().as_secs_f64() * 1e3, None); }
        if let Some((event, back)) = self.outage.take().filter(|_| now < self.shared.end) { self.shared.metrics.recovery(event, back.elapsed().as_secs_f64() * 1e3); }
        self.booted = true;
        if let Some((at, interval)) = &mut self.heartbeat { *at = now + *interval; }
        for (i, connector) in self.connectors.iter().enumerate() {
            let id = i + 1;
            let status = match connector.phase {
                Phase::Charging { .. } => "Charging",
                Phase::Stopping { ending, .. } if ending.is_cut_off() => connector.reported,
                Phase::Stopping { .. } => "Finishing",
                _ => "Available",
            };
            if status != connector.reported { self.queue.push_back((id, Step::Status(status))); }
            if let Phase::Stopping { .. } = connector.phase { self.queue.push_back((id, Step::Stop)); }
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
