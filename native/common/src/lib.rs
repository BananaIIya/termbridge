//! Shared by the TermBridge native worker and native daemon. Everything here is
//! process-agnostic: protocol constants and framing, the state tree and its
//! files, the output journal, process identity, and the data both sides of the
//! worker protocol exchange.

pub mod ansi;
pub mod boot;
pub mod contract;
pub mod diag;
pub mod paths;
pub mod peer;
pub mod procs;
pub mod protocol;
pub mod runs;
pub mod shell;
pub mod store;
pub mod util;
pub mod wire;
