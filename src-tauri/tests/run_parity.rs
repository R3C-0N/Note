//! Parité front ↔ Rust du bouton Exécuter (1.3.0, lot 7) : sur les cas de
//! `ui/src/lib/markdown/code/run-parity.json` (aussi lus par
//! `ui/src/lib/__tests__/code-run-parity.test.ts`), `code_in_note` accepte
//! le code envoyé par le front (`fenceCode`) exactement quand le front
//! propose Exécuter (`runnableFence`).

use note_app_lib::run::{RunLanguage, code_in_note};
use serde_json::Value;

#[test]
fn run_parity_cases() {
    let text = include_str!("../../ui/src/lib/markdown/code/run-parity.json");
    let json: Value = serde_json::from_str(text).expect("run-parity.json lisible");
    let cases = json["cases"].as_array().expect("cases");
    assert!(
        cases.len() >= 5,
        "au moins liste, citation, tabulation, non fermé, ~~~"
    );
    for c in cases {
        let name = c["name"].as_str().unwrap();
        let note = c["note"].as_str().unwrap();
        let code = c["code"].as_str().unwrap();
        let runnable = c["runnable"].as_bool().unwrap();
        let language: RunLanguage = serde_json::from_value(c["language"].clone())
            .unwrap_or_else(|e| panic!("{name} : langage {e}"));
        assert_eq!(
            code_in_note(note, language, code),
            runnable,
            "cas « {name} »"
        );
    }
}
