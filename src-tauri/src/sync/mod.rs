//! Hotkeys and memos shared between the owner's PCs through the relay server
//! (yMux-Server `PROTOCOL.md` section 9). All pure: `keys` (the space key and
//! what is derived from it), `envelope` (records on the wire), `merge` (what
//! two versions become), `phones` (which phones get the keys, their proposals
//! and the removal ledger) and `engine` (the state machine). The socket, the
//! secret store and the commands belong to the caller: `control` (all the
//! decisions, CLAUDE.md rule 23) and `runtime` (desktop only: the Tauri half).

pub mod control;
pub mod engine;
pub mod envelope;
pub mod keys;
pub mod merge;
pub mod phones;
#[cfg(feature = "desktop")]
pub mod runtime;
pub mod settings;

#[cfg(test)]
mod fixture_tests;
#[cfg(test)]
mod sim_tests;
