//! Counting while the test runs, and the report afterwards.

use crate::config::{Event, EventKind, Thresholds};
use serde::Serialize;
use std::{
    collections::{BTreeMap, HashMap},
    fmt::Write,
    sync::{atomic::{AtomicU64, Ordering::Relaxed}, Mutex},
};

const LOWEST: f64 = 0.01;
const STEP: f64 = 1.02;

/// Response times in buckets of 2%, so a long test does not need more memory.
#[derive(Default)]
pub struct Timings { buckets: Vec<u64>, count: u64, failed: u64, max: f64 }

#[derive(Serialize)]
pub struct Summary { count: u64, failed: u64, p50: f64, p95: f64, p99: f64, max: f64 }

fn round(value: f64, digits: i32) -> f64 {
    let factor = 10f64.powi(digits);
    (value * factor).round() / factor
}

impl Timings {
    pub fn add(&mut self, ms: f64, ok: bool) {
        self.count += 1;
        self.failed += u64::from(!ok);
        self.max = self.max.max(ms);
        let bucket = (ms.max(LOWEST) / LOWEST).ln() / STEP.ln();
        let bucket = bucket.round() as usize;
        if bucket >= self.buckets.len() { self.buckets.resize(bucket + 1, 0); }
        self.buckets[bucket] += 1;
    }

    pub fn percentile(&self, part: f64) -> f64 {
        let mut left = (self.count as f64 * part).ceil() as i64;
        for (bucket, count) in self.buckets.iter().enumerate() {
            left -= *count as i64;
            if left <= 0 && self.count > 0 { return round(self.max.min(LOWEST * STEP.powi(bucket as i32)), 1); }
        }
        0.0
    }

    fn summary(&self) -> Summary {
        Summary {
            count: self.count, failed: self.failed, max: round(self.max, 1),
            p50: self.percentile(0.5), p95: self.percentile(0.95), p99: self.percentile(0.99),
        }
    }
}

#[derive(Default)]
struct Recorded {
    requests: Timings,
    connections: Timings,
    actions: BTreeMap<&'static str, Timings>,
    errors: HashMap<String, u64>,
    /// By event.
    recoveries: Vec<Timings>,
    delay: Timings,
}

#[derive(Default)]
pub struct Metrics {
    recorded: Mutex<Recorded>,
    connected: AtomicU64,
    most_connected: AtomicU64,
    completed: AtomicU64,
    failed: AtomicU64,
}

impl Metrics {
    fn change(&self, update: impl FnOnce(&mut Recorded)) { update(&mut self.recorded.lock().unwrap()); }

    pub fn request(&self, action: &'static str, ms: f64, problem: Option<&str>) {
        self.change(|r| {
            r.requests.add(ms, problem.is_none());
            r.actions.entry(action).or_default().add(ms, problem.is_none());
            if let Some(problem) = problem { *r.errors.entry(format!("{action}: {problem}")).or_default() += 1; }
        });
    }
    pub fn connection(&self, ms: f64, problem: Option<&str>) {
        self.change(|r| {
            r.connections.add(ms, problem.is_none());
            if let Some(problem) = problem { *r.errors.entry(format!("connect: {problem}")).or_default() += 1; }
        });
    }
    pub fn recovery(&self, event: usize, ms: f64) {
        self.change(|r| {
            if r.recoveries.len() <= event { r.recoveries.resize_with(event + 1, Timings::default); }
            r.recoveries[event].add(ms, true);
        });
    }
    pub fn delay(&self, ms: f64) { self.change(|r| r.delay.add(ms, true)); }
    pub fn error(&self, problem: String) { self.change(|r| *r.errors.entry(problem).or_default() += 1); }
    pub fn session(&self, problem: Option<&str>) {
        match problem {
            None => { self.completed.fetch_add(1, Relaxed); }
            Some(problem) => {
                self.failed.fetch_add(1, Relaxed);
                self.error(format!("session: {problem}"));
            }
        }
    }
    pub fn online(&self) { self.most_connected.fetch_max(self.connected.fetch_add(1, Relaxed) + 1, Relaxed); }
    pub fn offline(&self) { self.connected.fetch_sub(1, Relaxed); }
    pub fn connected_now(&self) -> u64 { self.connected.load(Relaxed) }

    pub fn report(&self, chargers: usize, seconds: f64, events: &[Event], thresholds: &Thresholds) -> Report {
        let r = self.recorded.lock().unwrap();
        let sessions = Sessions { completed: self.completed.load(Relaxed), failed: self.failed.load(Relaxed) };
        let (requests, connections) = (r.requests.summary(), r.connections.summary());
        let nobody = Timings::default();
        let events: Vec<Recovery> = events.iter().enumerate().map(|(i, event)| {
            let mut recovery = r.recoveries.get(i).unwrap_or(&nobody).summary();
            recovery.failed = event.count.saturating_sub(recovery.count);
            recovery.count = event.count;
            Recovery { kind: event.kind, at: event.label.clone(), recovery }
        }).collect();
        let struck: u64 = events.iter().map(|e| e.recovery.count).sum();
        let missing: u64 = events.iter().map(|e| e.recovery.failed).sum();
        let attempts = requests.count + connections.count + sessions.completed + sessions.failed + struck;
        let error_rate = if attempts == 0 { 1.0 }
            else { (requests.failed + connections.failed + sessions.failed + missing) as f64 / attempts as f64 };

        let mut exceeded = Vec::new();
        if requests.count == 0 { exceeded.push("not a single request reached the CSMS".to_string()); }
        for (name, limit, actual, unit) in [
            ("p50", thresholds.p50, requests.p50, " ms"), ("p95", thresholds.p95, requests.p95, " ms"),
            ("p99", thresholds.p99, requests.p99, " ms"), ("errors", thresholds.errors, error_rate, ""),
        ] {
            if let Some(limit) = limit.filter(|limit| actual > *limit) {
                exceeded.push(format!("{name} is {}{unit}, the limit is {limit}{unit}", round(actual, 4)));
            }
        }
        if let Some(limit) = thresholds.recovery {
            for Recovery { kind, at, recovery } in &events {
                let kind = kind.name();
                if recovery.failed > 0 {
                    exceeded.push(format!("{} of {} chargers did not come back after the {kind} at {at}", recovery.failed, recovery.count));
                } else if recovery.max > limit {
                    exceeded.push(format!("recovery from the {kind} at {at} took {} ms, the limit is {limit} ms", recovery.max));
                }
            }
        }
        let mut errors: Vec<Occurrence> = r.errors.iter()
            .map(|(problem, count)| Occurrence { problem: problem.clone(), count: *count }).collect();
        errors.sort_by(|a, b| b.count.cmp(&a.count));
        Report {
            passed: exceeded.is_empty(), exceeded, chargers, connected: self.most_connected.load(Relaxed),
            seconds: round(seconds, 1), requests_per_second: round(requests.count as f64 / seconds, 1),
            error_rate: round(error_rate, 4), sessions, requests, connections,
            actions: r.actions.iter().map(|(action, timings)| (*action, timings.summary())).collect(),
            events, errors, violations: [], simulator_delay_ms: r.delay.percentile(0.99),
        }
    }
}

#[derive(Serialize)]
pub struct Sessions { completed: u64, failed: u64 }
#[derive(Serialize)]
pub struct Recovery {
    #[serde(rename = "type")]
    kind: EventKind,
    at: String,
    recovery: Summary,
}
#[derive(Serialize)]
pub struct Occurrence { problem: String, count: u64 }

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Report {
    pub passed: bool,
    exceeded: Vec<String>,
    chargers: usize,
    connected: u64,
    seconds: f64,
    requests_per_second: f64,
    error_rate: f64,
    sessions: Sessions,
    requests: Summary,
    connections: Summary,
    actions: BTreeMap<&'static str, Summary>,
    events: Vec<Recovery>,
    errors: Vec<Occurrence>,
    violations: [Occurrence; 0],
    simulator_delay_ms: f64,
}

impl Report {
    /// The same text as formatLoadReport() of the npm package.
    pub fn text(&self) -> String {
        let mut out = format!("Load test {}\n", if self.passed { "PASSED" } else { "FAILED" });
        for line in &self.exceeded { let _ = writeln!(out, "  {line}"); }
        let _ = writeln!(out, "\n{} of {} chargers connected, {} s, {} requests/s, {}% errors",
            self.connected, self.chargers, self.seconds, self.requests_per_second, round(self.error_rate * 100.0, 2));
        let _ = writeln!(out, "Sessions: {} completed, {} failed\n", self.sessions.completed, self.sessions.failed);
        let _ = writeln!(out, "{:<32}{:>10}{:>10}{:>10}{:>10}{:>10}{:>10}", "Response times in ms", "count", "failed", "p50", "p95", "p99", "max");
        let mut row = |name: &str, s: &Summary| {
            let _ = writeln!(out, "{name:<32}{:>10}{:>10}{:>10}{:>10}{:>10}{:>10}", s.count, s.failed, s.p50, s.p95, s.p99, s.max);
        };
        row("all requests", &self.requests);
        for (action, summary) in &self.actions { row(&format!("  {action}"), summary); }
        row("connecting", &self.connections);
        for Recovery { kind, at, recovery } in &self.events { row(&format!("back after {} at {at}", kind.name()), recovery); }
        if !self.errors.is_empty() { out.push_str("\nErrors\n"); }
        for Occurrence { problem, count } in self.errors.iter().take(10) { let _ = writeln!(out, "  {count}x {problem}"); }
        if self.simulator_delay_ms > 100.0 {
            let _ = writeln!(out, "\nWarning: this computer was too busy ({} ms behind), so the response times are not reliable. Use fewer chargers.", self.simulator_delay_ms);
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn percentiles_are_within_two_percent() {
        let mut timings = Timings::default();
        for ms in 1..=1000 { timings.add(ms as f64, ms % 10 != 0); }
        for (part, expected) in [(0.5, 500.0), (0.95, 950.0), (0.99, 990.0)] {
            assert!((timings.percentile(part) - expected).abs() <= expected * 0.02);
        }
        assert_eq!((timings.summary().failed, timings.summary().max), (100, 1000.0));
    }

    #[test]
    fn fails_without_requests_and_above_a_threshold() {
        let metrics = Metrics::default();
        let limits = Thresholds { p95: Some(10.0), errors: Some(0.1), ..Default::default() };
        assert!(!metrics.report(1, 1.0, &[], &Thresholds::default()).passed);
        metrics.request("Heartbeat", 5.0, None);
        assert!(metrics.report(1, 1.0, &[], &limits).passed);
        metrics.request("Heartbeat", 50.0, Some("no answer in time"));
        assert_eq!(metrics.report(1, 1.0, &[], &limits).exceeded, ["p95 is 49.9 ms, the limit is 10 ms", "errors is 0.5, the limit is 0.1"]);
    }
}
