//! Besoins de la maquette : liens/backlinks, récents, fil d'Ariane, création
//! rapide, commentaires, surlignage/couleur.

use std::fs;

use note_core::dotnote::read_index;
use note_core::{
    CommentAnchor, CoreError, FsPageStore, LinkKind, PageStore, StoreOptions, Uuid, init_workspace,
};

fn setup() -> (tempfile::TempDir, FsPageStore) {
    let dir = tempfile::tempdir().unwrap();
    init_workspace(dir.path(), "Test").unwrap();
    let store = FsPageStore::open(dir.path()).unwrap();
    (dir, store)
}

fn content(store: &FsPageStore, id: Uuid) -> String {
    store.get_page(id).unwrap().content
}

#[test]
fn outgoing_links_unresolved_and_code_ignored() {
    let (_d, s) = setup();
    let cible = s.create_page(None, "Cible", false).unwrap().meta.id;
    let src = s.create_page(None, "Source", false).unwrap().meta.id;
    s.update_content(
        src,
        "[[Cible]] `[[Cible]]` [[Inexistant]]\n```\n[[Cible]]\n```\n[x](Cible.md)",
    )
    .unwrap();
    let links = s.outgoing_links(src).unwrap();
    assert_eq!(links.len(), 3, "{links:?}");
    assert_eq!(links[0].target, Some(cible));
    assert_eq!(links[1].target_text, "Inexistant");
    assert_eq!(links[1].target, None);
    assert_eq!(links[2].kind, LinkKind::Markdown);
    assert_eq!(links[2].target, Some(cible));
    assert_eq!(s.backlinks(cible).unwrap().len(), 2);

    // Le lien non résolu se résout quand la page apparaît.
    let new = s.create_page(None, "inexistant", false).unwrap().meta.id;
    assert_eq!(s.outgoing_links(src).unwrap()[1].target, Some(new));
    // ...et redevient non résolu à sa suppression.
    s.delete(new).unwrap();
    assert_eq!(s.outgoing_links(src).unwrap()[1].target, None);
}

#[test]
fn ambiguous_titles_resolve_to_closest() {
    let (_d, s) = setup();
    let root_note = s.create_page(None, "Note", false).unwrap().meta.id;
    let a = s.create_page(None, "A", true).unwrap().meta.id;
    let b = s.create_page(None, "B", true).unwrap().meta.id;
    let c = s.create_page(None, "C", true).unwrap().meta.id;
    let a_note = s.create_page(Some(a), "Note", false).unwrap().meta.id;
    let b_note = s.create_page(Some(b), "Note", false).unwrap().meta.id;
    let b_sub = s.create_page(Some(b), "Sub", true).unwrap().meta.id;
    let in_a = s.create_page(Some(a), "Src", false).unwrap().meta.id;
    let in_b_sub = s.create_page(Some(b_sub), "Src", false).unwrap().meta.id;
    let in_c = s.create_page(Some(c), "Src", false).unwrap().meta.id;
    let ete = s.create_page(None, "Été", false).unwrap().meta.id;

    assert_eq!(s.resolve_link(in_a, "[[note]]").unwrap(), Some(a_note)); // même dossier
    assert_eq!(s.resolve_link(in_b_sub, "[[Note]]").unwrap(), Some(b_note)); // ancêtre
    assert_eq!(s.resolve_link(in_c, "[[Note]]").unwrap(), Some(root_note)); // racine
    assert_eq!(s.resolve_link(in_c, "[[B/Note]]").unwrap(), Some(b_note)); // chemin
    assert_eq!(
        s.resolve_link(in_c, "[[NOTE#x|y]]").unwrap(),
        Some(root_note)
    );
    assert_eq!(s.resolve_link(in_c, "ete").unwrap(), Some(ete)); // casse + accents
    assert_eq!(s.resolve_link(in_a, "Note.md").unwrap(), Some(a_note)); // relatif
    assert_eq!(s.resolve_link(in_a, "../B/Note.md").unwrap(), Some(b_note));
    assert_eq!(
        s.resolve_link(in_a, "[t](../B/Note.md#h)").unwrap(),
        Some(b_note)
    );
    assert_eq!(s.resolve_link(in_a, "[[#ancre]]").unwrap(), Some(in_a));
    assert_eq!(s.resolve_link(in_a, "[[Personne]]").unwrap(), None);
    // Sans dossier commun : le premier par chemin (A/Note avant B/Note).
    s.delete(root_note).unwrap();
    assert_eq!(s.resolve_link(in_c, "[[Note]]").unwrap(), Some(a_note));
}

#[test]
fn backlinks_have_context() {
    let (_d, s) = setup();
    let t = s.create_page(None, "Cible", false).unwrap().meta.id;
    let a = s.create_page(None, "Alpha", false).unwrap().meta.id;
    let b = s.create_page(None, "Beta", false).unwrap().meta.id;
    s.update_content(b, "intro\nvoir [[Cible|ici]] pour plus\nfin")
        .unwrap();
    s.update_content(a, "lien [x](Cible.md)").unwrap();
    s.update_content(t, "[[Cible]] auto-lien ignoré").unwrap();
    let bl = s.backlinks(t).unwrap();
    assert_eq!(bl.len(), 2);
    assert_eq!(bl[0].source.title, "Alpha");
    assert_eq!(bl[1].context, "voir [[Cible|ici]] pour plus");
    let json = serde_json::to_value(&bl[1]).unwrap();
    assert_eq!(json["link"]["kind"], "wiki");
    assert_eq!(json["link"]["targetText"], "Cible");
    assert!(json["link"]["startUtf16"].is_number());
    assert_eq!(json["source"]["title"], "Beta");
}

#[test]
fn links_rewritten_after_rename_and_moves() {
    let (dir, s) = setup();
    let target = s.create_page(None, "Cible", false).unwrap().meta.id;
    let src = s.create_page(None, "Source", false).unwrap().meta.id;
    let other = s.create_page(None, "Autre", false).unwrap().meta.id;
    s.update_content(
        src,
        "[[Cible]], [[cible#sec|alias]], [l](Cible.md#h), `[[Cible]]`, [[Autre]]",
    )
    .unwrap();
    s.take_changed_pages();

    // 1. Renommage de la page cible.
    s.rename(target, "Nouvelle cible").unwrap();
    assert_eq!(
        content(&s, src),
        "[[Nouvelle cible]], [[Nouvelle cible#sec|alias]], [l](Nouvelle%20cible.md#h), `[[Cible]]`, [[Autre]]"
    );
    assert_eq!(s.take_changed_pages(), vec![src]);
    assert!(s.take_changed_pages().is_empty());
    let disk = fs::read_to_string(dir.path().join("Source.md")).unwrap();
    assert!(disk.contains("[[Nouvelle cible#sec|alias]]"));
    assert!(
        read_index(dir.path())
            .iter()
            .any(|e| e.content_snippet.contains("[[Nouvelle cible]]"))
    );

    // 2. Déplacement de la cible dans un dossier : wiki inchangé (titre unique),
    //    lien Markdown recalculé.
    let f = s.create_page(None, "F", true).unwrap().meta.id;
    s.move_page(target, Some(f), 0).unwrap();
    assert_eq!(
        content(&s, src),
        "[[Nouvelle cible]], [[Nouvelle cible#sec|alias]], [l](F/Nouvelle%20cible.md#h), `[[Cible]]`, [[Autre]]"
    );
    assert_eq!(s.backlinks(target).unwrap().len(), 3);

    // 3. Déplacement de la page source elle-même.
    let g = s.create_page(None, "G", true).unwrap().meta.id;
    s.move_page(src, Some(g), 0).unwrap();
    assert!(
        content(&s, src).contains("[l](../F/Nouvelle%20cible.md#h)"),
        "{}",
        content(&s, src)
    );
    assert_eq!(s.take_changed_pages(), vec![src]);

    // 4. Renommage du dossier contenant la cible + lien wiki en forme chemin.
    s.update_content(other, "[[F/Nouvelle cible]] et [m](F/Nouvelle%20cible.md)")
        .unwrap();
    s.rename(f, "Dossier X").unwrap();
    assert!(
        content(&s, src).contains("[l](../Dossier%20X/Nouvelle%20cible.md#h)"),
        "{}",
        content(&s, src)
    );
    assert_eq!(
        content(&s, other),
        "[[Dossier X/Nouvelle cible]] et [m](Dossier%20X/Nouvelle%20cible.md)"
    );
    let mut changed = s.take_changed_pages();
    changed.sort();
    let mut expected = vec![src, other];
    expected.sort();
    assert_eq!(changed, expected);

    // 5. Déplacement du dossier dans G : liens Markdown recalculés ; le lien wiki
    //    `[[Dossier X/Nouvelle cible]]` reste valide (suffixe de chemin) et n'est pas touché.
    s.move_page(f, Some(g), 0).unwrap();
    assert!(
        content(&s, src).contains("[l](Dossier%20X/Nouvelle%20cible.md#h)"),
        "{}",
        content(&s, src)
    );
    assert_eq!(
        content(&s, other),
        "[[Dossier X/Nouvelle cible]] et [m](G/Dossier%20X/Nouvelle%20cible.md)"
    );
    assert_eq!(
        s.outgoing_links(other)
            .unwrap()
            .iter()
            .filter(|l| l.target == Some(target))
            .count(),
        2
    );

    // Tout est cohérent après réouverture.
    let reopened = FsPageStore::open(dir.path()).unwrap();
    assert_eq!(reopened.backlinks(target).unwrap().len(), 5);
}

#[test]
fn ambiguous_title_after_rename_uses_path_form() {
    let (_d, s) = setup();
    let a = s.create_page(None, "A", true).unwrap().meta.id;
    let b = s.create_page(None, "B", true).unwrap().meta.id;
    let in_a = s.create_page(Some(a), "Doc", false).unwrap().meta.id;
    let _in_b = s.create_page(Some(b), "Doc", false).unwrap().meta.id;
    let x = s.create_page(Some(b), "X", false).unwrap().meta.id;
    let src = s.create_page(Some(b), "Src", false).unwrap().meta.id;
    s.update_content(src, "[[X]]").unwrap();
    // X renommé en "Doc (2)"... non : on le déplace dans A sous le nom Doc → collision
    // de titre ; le lien doit rester sur X via la forme chemin.
    s.rename(x, "Y").unwrap();
    assert_eq!(content(&s, src), "[[Y]]");
    s.move_page(x, Some(a), 0).unwrap();
    assert_eq!(s.resolve_link(src, "[[Y]]").unwrap(), Some(x));
    s.rename(in_a, "Z").unwrap();
    s.rename(x, "Doc").unwrap();
    // "Doc" depuis B résoudrait B/Doc : la forme chemin est utilisée.
    assert_eq!(content(&s, src), "[[A/Doc]]");
    assert_eq!(s.outgoing_links(src).unwrap()[0].target, Some(x));
}

#[test]
fn rewrite_can_be_disabled() {
    let dir = tempfile::tempdir().unwrap();
    let opts = StoreOptions {
        rewrite_links: false,
        ..StoreOptions::default()
    };
    let s = FsPageStore::open_with(dir.path(), opts).unwrap();
    let t = s.create_page(None, "Cible", false).unwrap().meta.id;
    let src = s.create_page(None, "Src", false).unwrap().meta.id;
    s.update_content(src, "[[Cible]]").unwrap();
    s.rename(t, "Autre").unwrap();
    assert_eq!(content(&s, src), "[[Cible]]");
    assert!(s.take_changed_pages().is_empty());
    assert_eq!(s.outgoing_links(src).unwrap()[0].target, None);
}

#[test]
fn external_edit_updates_links() {
    let (dir, s) = setup();
    let t = s.create_page(None, "Cible", false).unwrap().meta.id;
    let src = s.create_page(None, "Src", false).unwrap().meta.id;
    let text = fs::read_to_string(dir.path().join("Src.md")).unwrap() + "[[Cible]]";
    fs::write(dir.path().join("Src.md"), text).unwrap();
    s.refresh_path("Src.md").unwrap();
    assert_eq!(s.backlinks(t).unwrap().len(), 1);
    s.reload().unwrap();
    assert_eq!(s.backlinks(t).unwrap()[0].source.id, src);
}

#[test]
fn recent_pages() {
    let (dir, s) = setup();
    let a = s.create_page(None, "A", false).unwrap().meta.id;
    let b = s.create_page(None, "B", false).unwrap().meta.id;
    let c = s.create_page(None, "C", false).unwrap().meta.id;
    let _f = s.create_page(None, "F", true).unwrap();
    std::thread::sleep(std::time::Duration::from_millis(5));
    s.update_content(c, "récent").unwrap();
    s.mark_opened(b).unwrap();
    s.mark_opened(a).unwrap();
    s.mark_opened(b).unwrap();
    let r = s.recent(10).unwrap();
    let ids: Vec<_> = r.iter().map(|p| p.meta.id).collect();
    assert_eq!(ids, vec![b, a, c]); // dossiers exclus du complément
    assert!(r[0].opened_at.is_some() && r[2].opened_at.is_none());
    assert_eq!(s.recent(1).unwrap().len(), 1);
    let json: serde_json::Value =
        serde_json::from_str(&fs::read_to_string(dir.path().join(".note/recent.json")).unwrap())
            .unwrap();
    assert_eq!(json[0]["id"], b.to_string());
    assert!(json[0]["openedAt"].is_string());
    assert!(serde_json::to_value(&r[0]).unwrap()["openedAt"].is_string());

    s.delete(b).unwrap();
    let ids: Vec<_> = s.recent(10).unwrap().iter().map(|p| p.meta.id).collect();
    assert_eq!(ids[0], a);
    assert!(
        !fs::read_to_string(dir.path().join(".note/recent.json"))
            .unwrap()
            .contains(&b.to_string())
    );
    // Plafond de 50.
    for _ in 0..60 {
        let p = s.create_quick_note(None).unwrap();
        s.mark_opened(p.meta.id).unwrap();
    }
    let json: Vec<serde_json::Value> =
        serde_json::from_str(&fs::read_to_string(dir.path().join(".note/recent.json")).unwrap())
            .unwrap();
    assert_eq!(json.len(), 50);
    assert!(matches!(
        s.mark_opened(Uuid::new_v4()),
        Err(CoreError::NotFound(_))
    ));
}

#[test]
fn breadcrumb_child_count_and_quick_note() {
    let (_d, s) = setup();
    let f = s.create_page(None, "F", true).unwrap().meta.id;
    let g = s.create_page(Some(f), "G", true).unwrap().meta.id;
    let p = s.create_page(Some(g), "P", false).unwrap().meta.id;
    s.create_page(Some(f), "Q", false).unwrap();
    let crumbs: Vec<_> = s
        .breadcrumb(p)
        .unwrap()
        .into_iter()
        .map(|m| m.title)
        .collect();
    assert_eq!(crumbs, ["F", "G"]);
    assert!(s.breadcrumb(f).unwrap().is_empty());
    let tree = s.tree().unwrap();
    assert_eq!(tree[0].child_count, 2);
    assert_eq!(tree[0].children[0].child_count, 1);
    let json = serde_json::to_value(&tree[0]).unwrap();
    assert_eq!(json["childCount"], 2);

    let q1 = s.create_quick_note(None).unwrap();
    let q2 = s.create_quick_note(None).unwrap();
    let q3 = s.create_quick_note(Some(g)).unwrap();
    assert_eq!(q1.meta.title, "Untitled");
    assert_eq!(q2.meta.title, "Untitled (2)");
    assert_eq!(q3.meta.relative_path, "F/G/Untitled.md");
    assert_eq!(q3.meta.sort_order, 1);
}

#[test]
fn comments_crud_and_lifecycle() {
    let (dir, s) = setup();
    let f = s.create_page(None, "F", true).unwrap().meta.id;
    let p = s.create_page(Some(f), "P", false).unwrap().meta.id;
    let anchor = CommentAnchor {
        quote: "mot".into(),
        prefix: "un ".into(),
        suffix: " ici".into(),
    };
    let t = s
        .add_comment_thread(p, anchor.clone(), "Premier", Some("Moi"))
        .unwrap();
    let path = dir.path().join(".note/comments").join(format!("{p}.json"));
    assert!(path.is_file());
    let r = s.reply_comment(p, t.id, "Réponse", None).unwrap();
    let e = s.edit_comment(p, t.id, r.id, "Réponse modifiée").unwrap();
    assert!(e.edited_at.is_some());
    let t = s.set_thread_resolved(p, t.id, true).unwrap();
    assert!(t.resolved);
    let list = s.list_comments(p).unwrap();
    assert_eq!(list.len(), 1);
    assert_eq!(list[0].anchor, anchor);
    assert_eq!(list[0].messages.len(), 2);
    assert_eq!(list[0].messages[0].author.as_deref(), Some("Moi"));
    assert_eq!(list[0].messages[1].body, "Réponse modifiée");
    let raw: serde_json::Value = serde_json::from_str(&fs::read_to_string(&path).unwrap()).unwrap();
    assert!(raw[0]["createdAt"].is_string());
    assert!(raw[0]["messages"][1]["editedAt"].is_string());
    assert!(raw[0]["messages"][0].get("editedAt").is_none());

    // Erreurs.
    assert!(matches!(
        s.reply_comment(p, Uuid::new_v4(), "x", None),
        Err(CoreError::NotFound(_))
    ));
    assert!(matches!(
        s.list_comments(Uuid::new_v4()),
        Err(CoreError::NotFound(_))
    ));

    // Supprimer les messages un à un supprime le fil, puis le fichier.
    s.delete_comment(p, t.id, r.id).unwrap();
    s.delete_comment(p, t.id, list[0].messages[0].id).unwrap();
    assert!(s.list_comments(p).unwrap().is_empty());
    assert!(!path.exists());

    // Conservé au renommage / déplacement, supprimé avec le dossier parent.
    let t2 = s
        .add_comment_thread(p, CommentAnchor::default(), "Encore", None)
        .unwrap();
    s.rename(p, "P2").unwrap();
    s.move_page(p, None, 0).unwrap();
    s.move_page(p, Some(f), 0).unwrap();
    assert_eq!(s.list_comments(p).unwrap()[0].id, t2.id);
    let other = s.create_page(None, "Autre", false).unwrap().meta.id;
    let t3 = s
        .add_comment_thread(other, CommentAnchor::default(), "Garde", None)
        .unwrap();
    s.delete_thread(other, t3.id).unwrap();
    assert!(matches!(
        s.delete_thread(other, t3.id),
        Err(CoreError::NotFound(_))
    ));
    s.add_comment_thread(other, CommentAnchor::default(), "Garde", None)
        .unwrap();
    s.delete(f).unwrap();
    assert!(!path.exists());
    assert_eq!(s.list_comments(other).unwrap().len(), 1);
}

#[test]
fn highlight_and_color_stay_raw_text() {
    let (dir, s) = setup();
    let p = s.create_page(None, "Styles", false).unwrap().meta.id;
    let body = "Du ==texte surligné== et <span style=\"color:#d33\">rouge</span>.";
    s.update_content(p, body).unwrap();
    let idx = read_index(dir.path());
    assert_eq!(
        idx.iter().find(|e| e.id == p).unwrap().content_snippet,
        body
    );
    let doc = s
        .index_docs()
        .unwrap()
        .into_iter()
        .find(|d| d.id == p)
        .unwrap();
    assert_eq!(doc.content, body);
    let reopened = FsPageStore::open(dir.path()).unwrap();
    assert_eq!(reopened.get_page(p).unwrap().content, body);
    assert!(s.outgoing_links(p).unwrap().is_empty());
    assert_eq!(s.search("surligné", 5).unwrap()[0].id, p);
}
