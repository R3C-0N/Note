//! Dates au format écrit/lu par l'app .NET.
//!
//! .NET écrit `DateTime.ToString("O")` (Note.FileSystem/Repositories/FilePageRepository.cs:429-430),
//! soit `2026-11-21T10:00:00.1234567Z` pour une date UTC (7 décimales = ticks de 100 ns),
//! et relit avec `DateTime.TryParse(.., RoundtripKind)` (WorkspaceScanner.cs:136-137).

use chrono::{DateTime, NaiveDate, NaiveDateTime, Utc};

/// Formate comme `DateTime.ToString("O")` pour un `DateTime` UTC.
pub fn format_dotnet(dt: &DateTime<Utc>) -> String {
    let ticks = (dt.timestamp_subsec_nanos() % 1_000_000_000) / 100;
    format!("{}.{:07}Z", dt.format("%Y-%m-%dT%H:%M:%S"), ticks)
}

/// Lecture tolérante : RFC 3339 (avec `Z` ou décalage), date-heure sans fuseau
/// (considérée UTC, comme un `DateTimeKind.Unspecified`), ou date seule.
pub fn parse_dotnet(s: &str) -> Option<DateTime<Utc>> {
    let s = s.trim();
    if s.is_empty() {
        return None;
    }
    if let Ok(d) = DateTime::parse_from_rfc3339(s) {
        return Some(d.with_timezone(&Utc));
    }
    for fmt in [
        "%Y-%m-%dT%H:%M:%S%.f",
        "%Y-%m-%d %H:%M:%S%.f",
        "%Y-%m-%dT%H:%M",
    ] {
        if let Ok(n) = NaiveDateTime::parse_from_str(s, fmt) {
            return Some(n.and_utc());
        }
    }
    NaiveDate::parse_from_str(s, "%Y-%m-%d")
        .ok()
        .and_then(|d| d.and_hms_opt(0, 0, 0))
        .map(|n| n.and_utc())
}

/// Sérialisation serde au format .NET (pour `workspace.json`).
pub(crate) mod serde_dotnet {
    use chrono::{DateTime, Utc};
    use serde::{Deserialize, Deserializer, Serializer};

    pub fn serialize<S: Serializer>(dt: &DateTime<Utc>, s: S) -> Result<S::Ok, S::Error> {
        s.serialize_str(&super::format_dotnet(dt))
    }

    pub fn deserialize<'de, D: Deserializer<'de>>(d: D) -> Result<DateTime<Utc>, D::Error> {
        let raw = String::deserialize(d)?;
        Ok(super::parse_dotnet(&raw).unwrap_or(DateTime::<Utc>::UNIX_EPOCH))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::TimeZone;

    #[test]
    fn format_has_seven_fraction_digits() {
        let dt = Utc.with_ymd_and_hms(2026, 11, 21, 10, 5, 3).unwrap()
            + chrono::Duration::nanoseconds(123_456_700);
        assert_eq!(format_dotnet(&dt), "2026-11-21T10:05:03.1234567Z");
    }

    #[test]
    fn parses_dotnet_variants() {
        let utc = parse_dotnet("2026-11-21T10:05:03.1234567Z").unwrap();
        assert_eq!(format_dotnet(&utc), "2026-11-21T10:05:03.1234567Z");
        let off = parse_dotnet("2026-11-21T11:05:03.0000000+01:00").unwrap();
        assert_eq!(format_dotnet(&off), "2026-11-21T10:05:03.0000000Z");
        assert!(parse_dotnet("2026-11-21T10:05:03.0000000").is_some());
        assert!(parse_dotnet("2026-11-21").is_some());
        assert!(parse_dotnet("pas une date").is_none());
    }
}
