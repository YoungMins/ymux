//! The arithmetic behind the status bar's GPU figures: Windows `GPU Engine`
//! counter instances added up per adapter, as Task Manager does. Apart from
//! `sysmonitor` so that it is tested on every platform.

use std::collections::HashMap;

/// The adapter LUID and the engine of an instance name such as
/// `pid_1234_luid_0x00000000_0x00015D54_phys_0_eng_0_engtype_3D`.
fn parse_instance(name: &str) -> Option<(u64, &str)> {
    let (_, rest) = name.split_once("_luid_0x")?;
    let (high, rest) = rest.split_once("_0x")?;
    let (low, rest) = rest.split_once('_')?;
    let high = u32::from_str_radix(high, 16).ok()?;
    let low = u32::from_str_radix(low, 16).ok()?;
    let engine = rest.split_once("_engtype").map_or(rest, |(e, _)| e);
    Some(((u64::from(high) << 32) | u64::from(low), engine))
}

/// Percent busy per adapter LUID: each engine is the sum of its processes,
/// and the adapter is its busiest engine.
pub fn adapter_usage<S: AsRef<str>>(samples: &[(S, f64)]) -> HashMap<u64, f32> {
    let mut engines: HashMap<(u64, &str), f64> = HashMap::new();
    for (name, value) in samples {
        if let Some(key) = parse_instance(name.as_ref()) {
            if value.is_finite() && *value > 0.0 {
                *engines.entry(key).or_default() += value;
            }
        }
    }
    let mut adapters: HashMap<u64, f32> = HashMap::new();
    for ((luid, _), sum) in engines {
        let busiest = adapters.entry(luid).or_default();
        *busiest = busiest.max(sum.min(100.0) as f32);
    }
    adapters
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn processes_add_up_per_engine_and_the_busiest_engine_is_the_adapter() {
        let nv = "luid_0x00000000_0x00015D54_phys_0";
        let amd = "luid_0x00000001_0x00017299_phys_0";
        let samples = [
            (format!("pid_1_{nv}_eng_0_engtype_3D"), 30.0),
            (format!("pid_2_{nv}_eng_0_engtype_3D"), 25.0),
            (format!("pid_1_{nv}_eng_1_engtype_Copy"), 40.0),
            (format!("pid_1_{amd}_eng_0_engtype_3D"), 70.0),
            (format!("pid_2_{amd}_eng_0_engtype_3D"), 70.0),
            ("pid_3_luid_0xzz_0x1_phys_0_eng_0".to_string(), 90.0),
            ("_Total".to_string(), 90.0),
        ];
        let usage = adapter_usage(&samples);
        assert_eq!(usage.len(), 2);
        assert_eq!(usage[&0x15D54], 55.0);
        assert_eq!(usage[&0x1_0001_7299], 100.0);
    }
}
