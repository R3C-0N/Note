//! Faux `claude.exe` des tests (**jamais livré** : `required-features =
//! ["test-hooks"]`). Aucun appel réseau, aucune IA.
//!
//! - `--version` : écrit `2.1.339 (Claude Code)` ;
//! - `--fake-hang` : ne finit jamais (petit-enfant de `#child`) ;
//! - sinon : lit toute l'entrée standard ; avec `--input-format stream-json`
//!   (comme le vrai CLI), elle doit être faite de lignes JSON `user`
//!   (`{"type":"user","message":{"role":"user","content":[…]}}`), sinon
//!   erreur sur stderr et code 1 ; écrit un rapport JSON dans
//!   `FAKE_CLAUDE_REPORT` (arguments, dossier courant, environnement, entrée
//!   standard brute, messages décodés : texte et blocs joints — type, type de
//!   source, type MIME, titre, longueur des données, texte d'un document
//!   texte —, pid), puis rejoue le scénario `FAKE_CLAUDE_SCENARIO` (fichier ;
//!   à défaut, une réponse réussie). Format : voir `ai/testing.rs` (lignes
//!   émises telles quelles ; `#sleep ms`, `#hang`, `#exit n`, `#stderr t`,
//!   `#flood n`, `#longline n`, `#child`).

use std::io::{Read, Write};
use std::time::Duration;

const DEFAULT: &str = r#"{"type":"system","subtype":"init","tools":[],"mcp_servers":[],"model":"claude-haiku-5-5","permissionMode":"dontAsk","apiKeySource":"none","claude_code_version":"2.1.339"}
{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Bonjour"}}}
{"type":"assistant","message":{"content":[{"type":"text","text":"Bonjour"}]}}
{"type":"result","subtype":"success","is_error":false,"result":"Bonjour","total_cost_usd":0.0001,"usage":{"input_tokens":1,"output_tokens":1}}
"#;

fn json_str(s: &str) -> String {
    let mut o = String::from("\"");
    for c in s.chars() {
        match c {
            '"' => o.push_str("\\\""),
            '\\' => o.push_str("\\\\"),
            c if (c as u32) < 0x20 => o.push_str(&format!("\\u{:04x}", c as u32)),
            c => o.push(c),
        }
    }
    o.push('"');
    o
}

/// Lignes `stream-json` d'entrée décodées (comme le vrai CLI : une ligne
/// `user` par message), ou message d'erreur.
fn decode_stream_json(input: &str) -> Result<Vec<serde_json::Value>, String> {
    use serde_json::{Value, json};
    let mut messages = Vec::new();
    for line in input.lines().filter(|l| !l.trim().is_empty()) {
        let v: Value =
            serde_json::from_str(line).map_err(|e| format!("ligne stream-json illisible : {e}"))?;
        if v["type"] != "user" || v["message"]["role"] != "user" {
            return Err("message stream-json attendu : type user, role user".into());
        }
        let content = v["message"]["content"]
            .as_array()
            .ok_or("content doit être un tableau")?;
        let mut text = String::new();
        let mut blocks = Vec::new();
        for b in content {
            match b["type"].as_str() {
                Some("text") => text.push_str(b["text"].as_str().ok_or("bloc text sans texte")?),
                Some(t @ ("image" | "document")) => {
                    let src = &b["source"];
                    let data = src["data"].as_str().ok_or("source sans data")?;
                    let source_type = src["type"].as_str().ok_or("source sans type")?;
                    let mut block = json!({
                        "type": t,
                        "sourceType": source_type,
                        "mediaType": src["media_type"],
                        "title": b["title"],
                        "dataLen": data.len(),
                    });
                    if source_type == "text" {
                        block["data"] = Value::from(data);
                    }
                    blocks.push(block);
                }
                _ => return Err(format!("bloc inconnu : {}", b["type"])),
            }
        }
        messages.push(
            json!({ "text": text, "blocks": blocks, "parentToolUseId": v["parent_tool_use_id"] }),
        );
    }
    if messages.is_empty() {
        return Err("aucun message sur l'entrée standard".into());
    }
    Ok(messages)
}

fn hang() -> ! {
    loop {
        std::thread::sleep(Duration::from_secs(3600));
    }
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.iter().any(|a| a == "--version") {
        println!("2.1.339 (Claude Code)");
        return;
    }
    if args.iter().any(|a| a == "--fake-hang") {
        hang();
    }

    let mut input = Vec::new();
    let _ = std::io::stdin().read_to_end(&mut input);
    let input = String::from_utf8_lossy(&input).into_owned();
    let stream_json = args
        .windows(2)
        .any(|w| w[0] == "--input-format" && w[1] == "stream-json");
    let messages = if stream_json {
        match decode_stream_json(&input) {
            Ok(m) => serde_json::Value::from(m),
            Err(e) => {
                let _ = writeln!(std::io::stderr(), "Error: {e}");
                std::process::exit(1);
            }
        }
    } else {
        serde_json::Value::Null
    };

    if let Some(path) = std::env::var_os("FAKE_CLAUDE_REPORT") {
        let cwd = std::env::current_dir()
            .map(|p| p.display().to_string())
            .unwrap_or_default();
        let args_json: Vec<String> = args.iter().map(|a| json_str(a)).collect();
        let env_json: Vec<String> = std::env::vars_os()
            .map(|(k, v)| {
                format!(
                    "{}:{}",
                    json_str(&k.to_string_lossy()),
                    json_str(&v.to_string_lossy())
                )
            })
            .collect();
        let report = format!(
            "{{\"pid\":{},\"args\":[{}],\"cwd\":{},\"env\":{{{}}},\"stdin\":{},\"messages\":{}}}",
            std::process::id(),
            args_json.join(","),
            json_str(&cwd),
            env_json.join(","),
            json_str(&input),
            messages
        );
        let _ = std::fs::write(path, report);
    }

    let scenario = std::env::var_os("FAKE_CLAUDE_SCENARIO")
        .and_then(|p| std::fs::read_to_string(p).ok())
        .unwrap_or_else(|| DEFAULT.to_string());

    let stdout = std::io::stdout();
    let mut out = stdout.lock();
    for raw in scenario.lines() {
        let line = raw.trim_end_matches('\r');
        if line.trim().is_empty() || line.starts_with("##") {
            continue;
        }
        let Some(d) = line.strip_prefix('#') else {
            let _ = writeln!(out, "{line}");
            let _ = out.flush();
            continue;
        };
        let (name, arg) = d.split_once(' ').unwrap_or((d, ""));
        let num = arg.trim().parse::<u64>().unwrap_or(0);
        match name {
            "sleep" => std::thread::sleep(Duration::from_millis(num)),
            "hang" => hang(),
            "exit" => {
                let _ = out.flush();
                std::process::exit(arg.trim().parse().unwrap_or(0));
            }
            "stderr" => {
                let _ = writeln!(std::io::stderr(), "{arg}");
            }
            "flood" => {
                let line = format!(
                    "{{\"type\":\"stream_event\",\"event\":{{\"type\":\"content_block_delta\",\"index\":0,\"delta\":{{\"type\":\"text_delta\",\"text\":\"{}\"}}}}}}\n",
                    "x".repeat(1000)
                );
                let mut sent = 0u64;
                while sent < num {
                    if out.write_all(line.as_bytes()).is_err() {
                        std::process::exit(2);
                    }
                    sent += line.len() as u64;
                }
                let _ = out.flush();
            }
            "longline" => {
                let mut v = vec![b'x'; num as usize];
                v.push(b'\n');
                let _ = out.write_all(&v);
                let _ = out.flush();
            }
            "child" => {
                // Le petit-enfant hérite de la sortie standard : s'il survivait,
                // le lecteur de l'application ne verrait jamais la fin du flux.
                let exe = std::env::current_exe().expect("exe");
                match std::process::Command::new(exe)
                    .arg("--fake-hang")
                    .stdin(std::process::Stdio::null())
                    .spawn()
                {
                    Ok(c) => {
                        let _ = writeln!(out, "{{\"type\":\"fake_child\",\"pid\":{}}}", c.id());
                        let _ = out.flush();
                    }
                    Err(_) => std::process::exit(3),
                }
            }
            _ => {}
        }
    }
    let _ = out.flush();
}
