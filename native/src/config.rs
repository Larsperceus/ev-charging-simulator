//! The load test and its chargers, in the same JSON format as `loadTest()` of the npm package.

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::{net::IpAddr, path::Path, time::Duration};

const DEFAULT_URL: &str = "ws://localhost:9000/ocpp1.6";
/// Present in config files, but without influence on the load.
const IGNORED: [&str; 6] = ["name", "brand", "location", "locationId", "company", "environment"];

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RawConfig {
    chargers: Value,
    csms_url: Option<String>,
    #[serde(default)]
    defaults: Map<String, Value>,
    ramp_up: Option<f64>,
    duration: String,
    #[serde(default)]
    session: Session,
    #[serde(default)]
    events: Vec<RawEvent>,
    #[serde(default)]
    thresholds: Thresholds,
    #[serde(default)]
    local_addresses: Vec<IpAddr>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields, default)]
pub struct Session {
    pub minutes: f64,
    pub meter_interval: f64,
    pub pause: f64,
    pub id_tags: Vec<String>,
}

impl Default for Session {
    fn default() -> Self {
        Self { minutes: 5.0, meter_interval: 10.0, pause: 5.0, id_tags: Vec::new() }
    }
}

#[derive(Deserialize, Serialize, Clone, Copy, PartialEq, Debug)]
#[serde(rename_all = "camelCase")]
pub enum EventKind { NetworkLoss, PowerLoss, Reboot }

impl EventKind {
    pub fn name(self) -> &'static str {
        match self { EventKind::NetworkLoss => "networkLoss", EventKind::PowerLoss => "powerLoss", EventKind::Reboot => "reboot" }
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RawEvent {
    at: String,
    #[serde(rename = "type")]
    kind: EventKind,
    share: Option<f64>,
    #[serde(rename = "for")]
    length: Option<String>,
    spread: Option<String>,
}

/// Chargers that go away and come back.
pub struct Event {
    pub kind: EventKind,
    /// As in the file, for the report.
    pub label: String,
    /// Counted from the moment all chargers have started.
    pub at: Duration,
    pub length: Duration,
    pub spread: Duration,
    /// How many chargers it affects, out of `total`.
    pub count: u64,
    total: u64,
    offset: u64,
}

impl Event {
    /// Exactly `count` chargers, spread over all of them, without a list to remember.
    pub fn affects(&self, index: usize) -> bool {
        // A large prime number, so every index ends up in a different place
        const STEP: u64 = 1_000_000_007;
        (index as u64 * STEP + self.offset) % self.total < self.count
    }
}

#[derive(Deserialize, Default)]
#[serde(deny_unknown_fields)]
pub struct Thresholds {
    pub p50: Option<f64>,
    pub p95: Option<f64>,
    pub p99: Option<f64>,
    pub errors: Option<f64>,
    pub violations: Option<f64>,
    pub recovery: Option<f64>,
}

#[derive(Deserialize, Clone)]
#[serde(deny_unknown_fields)]
pub struct Auth {
    pub username: Option<String>,
    pub password: String,
}

#[derive(Deserialize, Clone, Default)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Boot {
    pub charge_box_serial_number: Option<String>,
    pub charge_point_model: Option<String>,
    pub charge_point_serial_number: Option<String>,
    pub charge_point_vendor: Option<String>,
    pub firmware_version: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Power {
    #[serde(default = "default_amps")]
    amps: f64,
    #[serde(default = "default_volts")]
    volts: f64,
    #[serde(default = "default_phases")]
    phases: f64,
}
fn default_amps() -> f64 { 16.0 }
fn default_volts() -> f64 { 230.0 }
fn default_phases() -> f64 { 1.0 }

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RawCharger {
    evse_id: String,
    connectors: Option<u32>,
    csms_url: Option<String>,
    auth: Option<Auth>,
    #[serde(default)]
    boot: Boot,
    power: Option<Power>,
}

pub struct ChargerConfig {
    pub id: String,
    pub connectors: u32,
    /// None for the URL of the test.
    pub url: Option<String>,
    pub auth: Option<Auth>,
    pub boot: Boot,
    pub watts: f64,
}

pub struct Config {
    pub chargers: Vec<ChargerConfig>,
    pub url: String,
    pub ramp_up: f64,
    pub duration: Duration,
    pub session: Session,
    /// In order of time, and never two at once.
    pub events: Vec<Event>,
    pub thresholds: Thresholds,
    pub local_addresses: Vec<IpAddr>,
}

fn parse_duration(text: &str) -> Result<Duration, String> {
    let split = text.find(|c: char| c.is_ascii_alphabetic()).unwrap_or(text.len());
    let (amount, unit) = text.split_at(split);
    let seconds = match unit { "ms" => 0.001, "s" => 1.0, "m" => 60.0, "h" => 3600.0, _ => 0.0 }
        * amount.parse::<f64>().unwrap_or(0.0);
    if seconds > 0.0 && seconds.is_finite() { Ok(Duration::from_secs_f64(seconds)) }
    else { Err(format!("Invalid duration \"{text}\". Use for example \"90s\", \"10m\" or \"1h\"")) }
}

fn plan(raw: Vec<RawEvent>, chargers: usize, duration: Duration) -> Result<Vec<Event>, String> {
    let mut events = Vec::new();
    for (i, event) in raw.into_iter().enumerate() {
        let share = event.share.unwrap_or(1.0);
        if !(share > 0.0) { return Err(format!("events[{i}].share must be greater than 0")); }
        if share > 1.0 { return Err(format!("events[{i}].share must be at most 1, which is all chargers")); }
        events.push(Event {
            kind: event.kind, at: parse_duration(&event.at)?, label: event.at,
            length: parse_duration(event.length.as_deref().unwrap_or("5s"))?,
            spread: event.spread.as_deref().map_or(Ok(Duration::ZERO), parse_duration)?,
            count: ((share * chargers as f64).round() as u64).max(1),
            total: chargers as u64, offset: fastrand::u64(..chargers as u64),
        });
    }
    events.sort_by_key(|event| event.at);
    for (i, event) in events.iter().enumerate() {
        let (kind, over) = (event.kind.name(), event.at + event.length + event.spread);
        if over >= duration { return Err(format!("The {kind} at {} must be over before the end of the test", event.label)); }
        if events.get(i + 1).is_some_and(|next| over > next.at) {
            return Err(format!("The {kind} at {} is not over when the next event starts", event.label));
        }
    }
    Ok(events)
}

fn read_json(path: &Path) -> Result<Value, String> {
    let text = std::fs::read_to_string(path).map_err(|e| format!("Cannot read {}: {e}", path.display()))?;
    serde_json::from_str(&text).map_err(|e| format!("{} is not valid JSON: {e}", path.display()))
}

/// The entries of a number, a list, or a file with one of the simple formats.
fn list_chargers(source: Value, directory: &Path) -> Result<Vec<Value>, String> {
    let entries = match source {
        Value::Number(n) => {
            let count = n.as_u64().ok_or("chargers must be a whole number")?;
            (1..=count).map(|i| Value::String(format!("EVSE-{i:03}"))).collect()
        }
        Value::Array(entries) => entries,
        Value::String(path) => match read_json(&directory.join(&path))? {
            Value::Array(entries) => entries,
            Value::Object(mut file) => match file.remove("evses").or_else(|| file.remove("evseIds")) {
                Some(Value::Array(entries)) => entries,
                _ => return Err(format!("{path} needs a list, or a list called evses or evseIds")),
            },
            _ => return Err(format!("No chargers found in {path}")),
        },
        _ => return Err("chargers must be a number, a list or a file".into()),
    };
    if entries.is_empty() { Err("A load test needs at least 1 charger".into()) } else { Ok(entries) }
}

fn charger(entry: Value, defaults: &Map<String, Value>) -> Result<ChargerConfig, String> {
    let mut merged = defaults.clone();
    match entry {
        Value::String(id) => { merged.insert("evseId".into(), Value::String(id)); }
        Value::Object(own) => for (key, value) in own {
            match (merged.get_mut(&key), value) {
                (_, Value::Null) => {}
                (Some(Value::Object(base)), Value::Object(value)) => base.extend(value),
                (_, value) => { merged.insert(key, value); }
            }
        },
        _ => return Err("A charger must be an evseId or an object".into()),
    }
    for key in IGNORED { merged.remove(key); }
    let label = merged.get("evseId").map(ToString::to_string).unwrap_or_default();
    let raw: RawCharger = serde_json::from_value(Value::Object(merged)).map_err(|e| format!("Charger {label}: {e}"))?;
    let id = raw.evse_id.trim().to_string();
    if id.is_empty() { return Err("A charger needs an evseId".into()); }
    Ok(ChargerConfig {
        id,
        connectors: raw.connectors.unwrap_or(1).max(1),
        url: raw.csms_url,
        auth: raw.auth,
        boot: raw.boot,
        watts: raw.power.map_or(16.0 * 230.0, |p| p.amps * p.volts * p.phases),
    })
}

/// `directory` is where relative paths start.
pub fn parse(text: &str, directory: &Path) -> Result<Config, String> {
    let raw: RawConfig = serde_json::from_str(text).map_err(|e| format!("Invalid load test: {e}"))?;
    if raw.thresholds.violations.is_some() {
        return Err("The native engine does not check OCPP, so it cannot use thresholds.violations. Use the engine \"node\"".into());
    }
    if raw.thresholds.recovery.is_some() && raw.events.is_empty() { return Err("thresholds.recovery needs events".into()); }
    let ramp_up = raw.ramp_up.unwrap_or(50.0);
    for (name, value) in [("rampUp", ramp_up), ("session.minutes", raw.session.minutes), ("session.meterInterval", raw.session.meter_interval)] {
        if !(value > 0.0) { return Err(format!("{name} must be greater than 0")); }
    }
    if !(raw.session.pause >= 0.0) { return Err("session.pause must be at least 0".into()); }

    let chargers = list_chargers(raw.chargers, directory)?.into_iter()
        .map(|entry| charger(entry, &raw.defaults)).collect::<Result<Vec<_>, _>>()?;
    let mut ids: Vec<&str> = chargers.iter().map(|c| c.id.as_str()).collect();
    ids.sort_unstable();
    if let Some(twice) = ids.windows(2).find(|pair| pair[0] == pair[1]) {
        return Err(format!("\"{}\" occurs more than once", twice[0]));
    }
    let duration = parse_duration(&raw.duration)?;
    Ok(Config {
        events: plan(raw.events, chargers.len(), duration)?,
        chargers,
        url: raw.csms_url.or_else(|| std::env::var("CSMS_URL").ok()).unwrap_or_else(|| DEFAULT_URL.into()),
        ramp_up,
        duration,
        session: raw.session,
        thresholds: raw.thresholds,
        local_addresses: raw.local_addresses,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse_here(text: &str) -> Result<Config, String> { parse(text, Path::new(".")) }

    #[test]
    fn reads_numbers_lists_and_defaults() {
        let config = parse_here(r#"{"chargers":2,"duration":"1.5m"}"#).unwrap();
        assert_eq!(config.chargers[1].id, "EVSE-002");
        assert_eq!(config.duration, Duration::from_secs(90));
        let config = parse_here(
            r#"{"chargers":["A",{"evseId":"B","brand":"x","power":{"amps":10}}],"duration":"1s",
                "defaults":{"connectors":2,"power":{"phases":3}}}"#).unwrap();
        assert_eq!((config.chargers[0].connectors, config.chargers[1].watts), (2, 6900.0));
    }

    #[test]
    fn an_event_affects_exactly_its_share() {
        for (chargers, share, expected) in [(10, 0.4, 4), (99_999, 0.2, 20_000), (3, 0.01, 1), (7, 1.0, 7)] {
            let config = parse_here(&format!(
                r#"{{"chargers":{chargers},"duration":"1m","events":[{{"at":"1s","type":"reboot","share":{share}}}]}}"#)).unwrap();
            assert_eq!((0..chargers).filter(|i| config.events[0].affects(*i)).count(), expected);
        }
    }

    #[test]
    fn refuses_what_would_silently_do_nothing() {
        for (text, expected) in [
            (r#"{"chargers":1,"duration":"1s","treshold":{}}"#, "treshold"),
            (r#"{"chargers":1,"duration":"10"}"#, "Invalid duration"),
            (r#"{"chargers":1,"duration":"1s","rampUp":0}"#, "rampUp"),
            (r#"{"chargers":1,"duration":"1s","thresholds":{"violations":0}}"#, "violations"),
            (r#"{"chargers":["A","A"],"duration":"1s"}"#, "more than once"),
            (r#"{"chargers":[{"evseId":"A","tls":{}}],"duration":"1s"}"#, "tls"),
            (r#"{"chargers":1,"duration":"1s","thresholds":{"recovery":1}}"#, "needs events"),
            (r#"{"chargers":1,"duration":"1s","events":[{"at":"1ms","type":"fire"}]}"#, "networkLoss"),
            (r#"{"chargers":1,"duration":"1s","events":[{"at":"1ms","type":"reboot","share":20}]}"#, "at most 1"),
            (r#"{"chargers":1,"duration":"1s","events":[{"at":"1ms","type":"reboot"}]}"#, "The reboot at 1ms must be over before the end"),
            (r#"{"chargers":1,"duration":"1s","events":[{"at":"2ms","type":"reboot","for":"1ms"},{"at":"1ms","type":"powerLoss","for":"5ms"}]}"#, "The powerLoss at 1ms is not over"),
            (r#"{"chargers":0,"duration":"1s"}"#, "at least 1"),
        ] {
            let error = parse_here(text).err().unwrap();
            assert!(error.contains(expected), "{error}");
        }
    }
}
