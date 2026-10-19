//! Write leases and pending claims (formerly apps/daemon/leases.ts, removed in S2).

use std::collections::HashMap;

use serde_json::Value;

use crate::obj;
use crate::results::{code, fail_with, ok, ok_with};

pub const DEFAULT_LEASE_MS: u64 = 15_000;
pub const CLAIM_TTL_MS: u64 = 5 * 60 * 1000;
pub const MAX_PENDING_CLAIMS: usize = 16;

#[derive(Clone, Debug)]
pub struct Lease {
    pub client_id: String,
    pub until: u64,
}

fn now() -> u64 {
    termbridge_common::util::now_ms()
}

pub fn iso(ms: u64) -> String {
    // new Date(ms).toISOString()
    let secs = (ms / 1000) as i64;
    let millis = ms % 1000;
    let days = secs.div_euclid(86_400);
    let rem = secs.rem_euclid(86_400);
    let (h, m, s) = (rem / 3600, (rem % 3600) / 60, rem % 60);
    // civil_from_days (Howard Hinnant)
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if month <= 2 { y + 1 } else { y };
    format!("{year:04}-{month:02}-{d:02}T{h:02}:{m:02}:{s:02}.{millis:03}Z")
}

#[derive(Default)]
pub struct LeaseTable {
    leases: HashMap<String, Lease>,
}

impl LeaseTable {
    pub fn delete(&mut self, id: &str) {
        self.leases.remove(id);
    }

    pub fn info(&self, id: &str) -> Value {
        match self.leases.get(id).filter(|lease| lease.until > now()) {
            Some(lease) => Value::Object(obj! { "holder" => lease.client_id.clone(), "until" => lease.until }),
            None => Value::Null,
        }
    }

    /// A write needs no lease of its own: it is refused only while another
    /// client holds an explicit one (terminal.lease). Writing never takes or
    /// renews a lease, so one client's input cannot lock the others out.
    pub fn check_write(&self, id: &str, client_id: Option<&str>) -> Value {
        let client = client_id.filter(|c| !c.is_empty()).unwrap_or("anon");
        if let Some(current) = self.leases.get(id).filter(|lease| lease.until > now() && lease.client_id != client) {
            return fail_with(
                code::CONTROL_CONFLICT,
                &format!("Another client ({}) holds the write lease until {}; retry after it, or ask the user. A person attached to the terminal can still type.", current.client_id, iso(current.until)),
                obj! { "holder" => current.client_id.clone(), "until" => current.until },
            );
        }
        ok(obj! {})
    }

    pub fn acquire(&mut self, id: &str, client_id: &str, ttl_ms: Option<f64>) -> Value {
        if let Some(current) = self.leases.get(id).filter(|lease| lease.until > now() && lease.client_id != client_id) {
            return fail_with(code::CONTROL_CONFLICT, &format!("Write lease held by {}", current.client_id), obj! { "holder" => current.client_id.clone(), "until" => current.until });
        }
        let ttl = ttl_ms.filter(|t| !t.is_nan()).unwrap_or(DEFAULT_LEASE_MS as f64).clamp(1000.0, 60_000.0);
        let until = now() + ttl as u64;
        self.leases.insert(id.to_string(), Lease { client_id: client_id.to_string(), until });
        ok_with(obj! { "holder" => client_id, "until" => until, "ttl_ms" => crate::util::json_number(ttl) }, "Lease acquired")
    }

    pub fn release(&mut self, id: &str, client_id: Option<&str>) -> Value {
        if let (Some(current), Some(client)) = (self.leases.get(id), client_id) {
            if current.client_id != client && current.until > now() {
                return crate::results::fail(code::CONTROL_CONFLICT, "Cannot release another client's lease");
            }
        }
        self.leases.remove(id);
        ok_with(obj! {}, "Lease released")
    }

    pub fn release_for(&mut self, id: &str, client_id: &str) {
        if self.leases.get(id).is_some_and(|lease| lease.client_id == client_id) {
            self.leases.remove(id);
        }
    }

    pub fn release_client(&mut self, client_id: &str) {
        self.leases.retain(|_, lease| lease.client_id != client_id);
    }
}

#[derive(Clone, Debug)]
pub struct PendingClaim {
    pub token: String,
    pub name: String,
    pub project_root: String,
    pub cwd: Option<String>,
    pub command: Option<String>,
    pub cols: Option<f64>,
    pub rows: Option<f64>,
    pub created_at: u64,
    pub expires_at: u64,
    pub client_id: Option<String>,
    pub consumed: bool,
    pub in_flight: bool,
}

#[derive(Default)]
pub struct ClaimStore {
    claims: HashMap<String, PendingClaim>,
}

impl ClaimStore {
    pub fn get(&self, token: &str) -> Option<PendingClaim> {
        self.claims.get(token).cloned()
    }

    pub fn update(&mut self, token: &str, f: impl FnOnce(&mut PendingClaim)) {
        if let Some(claim) = self.claims.get_mut(token) {
            f(claim);
        }
    }

    pub fn delete(&mut self, token: &str) {
        self.claims.remove(token);
    }

    pub fn sweep(&mut self) {
        let now = now();
        self.claims.retain(|_, claim| claim.expires_at > now);
    }

    pub fn add(&mut self, claim: PendingClaim) {
        self.sweep();
        self.claims.retain(|_, existing| !(existing.project_root == claim.project_root && existing.name == claim.name));
        while self.claims.len() >= MAX_PENDING_CLAIMS {
            let Some(oldest) = self.claims.values().min_by_key(|c| c.created_at).map(|c| c.token.clone()) else { break };
            self.claims.remove(&oldest);
        }
        self.claims.insert(claim.token.clone(), claim);
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn iso_matches_javascript() {
        assert_eq!(super::iso(0), "1970-01-01T00:00:00.000Z");
        assert_eq!(super::iso(1_789_367_005_361), "2026-09-14T06:23:25.361Z");
    }
}

#[cfg(test)]
mod write_lease_tests {
    use super::*;

    #[test]
    fn writing_never_takes_a_lease_and_only_an_explicit_one_refuses_others() {
        let mut table = LeaseTable::default();
        assert_eq!(table.check_write("t", Some("a"))["ok"], true);
        assert_eq!(table.check_write("t", Some("b"))["ok"], true, "a's write must not lock b out");
        assert_eq!(table.info("t"), Value::Null, "a write leaves no lease behind");

        assert_eq!(table.acquire("t", "a", None)["ok"], true);
        assert_eq!(table.check_write("t", Some("a"))["ok"], true, "the holder keeps writing");
        let refused = table.check_write("t", Some("b"));
        assert_eq!(refused["code"], code::CONTROL_CONFLICT);
        assert_eq!(refused["holder"], "a");
        table.release_client("a");
        assert_eq!(table.check_write("t", Some("b"))["ok"], true);
    }
}
