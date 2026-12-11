//! Réglages de l'assistant : deux `set_settings` simultanés laissent le
//! service dans l'état du **dernier fichier écrit** (écriture et application
//! sous un même verrou).

use std::sync::{Arc, Barrier};

use note_app_lib::config::Settings;
use note_app_lib::events::NoopSink;
use note_app_lib::state::AppCore;

#[test]
fn concurrent_set_settings_keep_service_and_file_in_step() {
    let tmp = tempfile::tempdir().unwrap();
    let core = Arc::new(AppCore::new(tmp.path().join("config"), Arc::new(NoopSink)));
    for round in 0..200 {
        let barrier = Arc::new(Barrier::new(2));
        let threads: Vec<_> = [true, false]
            .into_iter()
            .map(|enabled| {
                let core = Arc::clone(&core);
                let barrier = Arc::clone(&barrier);
                std::thread::spawn(move || {
                    let st = Settings {
                        ai_enabled: Some(enabled),
                        ai_consent: Some(enabled),
                        ..Settings::default()
                    };
                    barrier.wait();
                    core.set_settings(st).unwrap();
                })
            })
            .collect();
        for t in threads {
            t.join().unwrap();
        }
        let file = core.get_settings().unwrap();
        assert_eq!(core.ai().enabled(), file.ai_enabled(), "tour {round}");
        assert_eq!(
            core.ai().consented(),
            file.ai_consent.unwrap_or(false),
            "tour {round}"
        );
    }
}
