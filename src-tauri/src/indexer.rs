//! Adaptateur tantivy (`note-search`) vers le contrat `note_core::SearchIndexer`.
//!
//! Les écritures du store (`upsert`, `remove`, `rebuild`) sont **mises en file**
//! et appliquées par un thread dédié, par lots (un commit tantivy par lot au lieu
//! d'un par frappe d'autosave). Le store n'attend donc jamais tantivy, et un
//! `rebuild` (à chaque (re)chargement du workspace) ne bloque pas l'UI.
//!
//! Garanties :
//! - **ordre** : la file est FIFO et le store appelle l'indexeur sous son propre
//!   verrou, donc l'ordre de la file est celui des états du store. Un `rebuild`
//!   remplace tout ce qui le précède dans la file ; les opérations postérieures
//!   s'appliquent par-dessus ;
//! - **mémoire bornée pour les rebuilds** : le contenu d'un `rebuild` n'est pas
//!   dans la file mais dans un emplacement unique numéroté ; un rebuild plus
//!   récent remplace l'ancien encore en attente (qui n'est jamais appliqué) ;
//! - **au mieux** : l'échec d'un élément n'empêche pas d'appliquer le reste du lot ;
//! - **panique** : rattrapée, signalée par `on_error`, le thread continue ;
//! - `search` vide d'abord la file (lecture de ses propres écritures) ;
//! - [`TantivyIndexer::shutdown`] (ou le drop) applique ce qui reste, arrête le
//!   thread et libère l'index — donc son verrou d'écriture.

use std::collections::HashMap;
use std::panic::AssertUnwindSafe;
use std::path::{Path, PathBuf};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex, MutexGuard};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use note_core::{CoreError, IndexDoc, SearchHit, SearchIndexer};
use note_search::{SearchError, SearchIndex};
use uuid::Uuid;

/// Dossier de l'index, relatif au workspace. Sous `.note/` : ignoré par le
/// scanner (`scanner.rs`, `.note` exclu) et par le watcher (`watcher.rs::is_ignored`).
pub const INDEX_DIR: &[&str] = &[".note", "search-index"];

/// Fenêtre de regroupement : après une opération, on attend jusqu'à ce délai
/// d'autres opérations pour les valider dans le même commit.
const COALESCE: Duration = Duration::from_millis(40);
/// Taille maximale d'un lot.
const MAX_BATCH: usize = 2000;
/// Attente maximale de la file avant une recherche.
const FLUSH_TIMEOUT: Duration = Duration::from_secs(5);

pub fn index_dir(root: &Path) -> PathBuf {
    INDEX_DIR.iter().fold(root.to_path_buf(), |p, c| p.join(c))
}

/// Rappel d'erreur du thread d'indexation.
pub type ErrorCallback = Arc<dyn Fn(String) + Send + Sync>;

type Doc = note_search::IndexDoc;

enum Op {
    Upsert(Doc),
    Remove(Uuid),
    /// Marqueur : le contenu est dans `RebuildSlot` sous ce numéro.
    Rebuild(u64),
    Flush(Sender<()>),
    #[cfg(test)]
    Panic,
}

/// Dernier instantané de rebuild en attente (un seul à la fois).
#[derive(Default)]
struct RebuildSlot {
    seq: u64,
    docs: Option<Vec<Doc>>,
}

/// Opérations d'index utilisées par le thread (abstraites pour les tests).
trait IndexBackend {
    fn rebuild(&self, docs: &[Doc]) -> Result<(), SearchError>;
    fn upsert_many(&self, docs: &[Doc]) -> Result<(), SearchError>;
    fn upsert(&self, doc: &Doc) -> Result<(), SearchError>;
    fn remove(&self, id: Uuid) -> Result<(), SearchError>;
}

impl IndexBackend for SearchIndex {
    fn rebuild(&self, docs: &[Doc]) -> Result<(), SearchError> {
        SearchIndex::rebuild(self, docs)
    }
    fn upsert_many(&self, docs: &[Doc]) -> Result<(), SearchError> {
        SearchIndex::upsert_many(self, docs)
    }
    fn upsert(&self, doc: &Doc) -> Result<(), SearchError> {
        SearchIndex::upsert(self, doc)
    }
    fn remove(&self, id: Uuid) -> Result<(), SearchError> {
        SearchIndex::remove(self, id)
    }
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

/// `SearchIndexer` adossé à un [`SearchIndex`], écritures asynchrones.
pub struct TantivyIndexer {
    /// `None` après `shutdown`.
    index: Mutex<Option<Arc<SearchIndex>>>,
    tx: Mutex<Option<Sender<Op>>>,
    slot: Arc<Mutex<RebuildSlot>>,
    worker: Mutex<Option<JoinHandle<()>>>,
    last_error: Arc<Mutex<Option<String>>>,
}

impl std::fmt::Debug for TantivyIndexer {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("TantivyIndexer")
            .field("running", &lock(&self.tx).is_some())
            .finish()
    }
}

impl TantivyIndexer {
    /// Démarre le thread d'indexation. `on_error` reçoit chaque erreur (sinon
    /// elle est gardée pour [`take_error`](Self::take_error)).
    pub fn spawn(index: Arc<SearchIndex>, on_error: Option<ErrorCallback>) -> Self {
        let (tx, rx) = mpsc::channel();
        let last_error = Arc::new(Mutex::new(None));
        let slot = Arc::new(Mutex::new(RebuildSlot::default()));
        let worker_index = Arc::clone(&index);
        let worker_slot = Arc::clone(&slot);
        let worker_error = Arc::clone(&last_error);
        let report: ErrorCallback = match on_error {
            Some(cb) => cb,
            None => Arc::new(move |msg| *lock(&worker_error) = Some(msg)),
        };
        let worker = std::thread::Builder::new()
            .name("note-indexer".into())
            .spawn(move || worker_loop(worker_index.as_ref(), &rx, &worker_slot, &report))
            .ok();
        if worker.is_none() {
            *lock(&last_error) = Some("thread d'indexation non démarré".into());
        }
        Self {
            index: Mutex::new(Some(index)),
            tx: Mutex::new(worker.as_ref().map(|_| tx)),
            slot,
            worker: Mutex::new(worker),
            last_error,
        }
    }

    fn send(&self, op: Op) -> bool {
        lock(&self.tx)
            .as_ref()
            .is_some_and(|tx| tx.send(op).is_ok())
    }

    /// Attend que toutes les opérations déjà en file soient appliquées.
    /// `false` si le délai expire ou si l'indexeur est arrêté.
    pub fn flush(&self, timeout: Duration) -> bool {
        let (ack, done) = mpsc::channel();
        self.send(Op::Flush(ack)) && done.recv_timeout(timeout).is_ok()
    }

    /// Dernière erreur du thread (consommée ; seulement sans `on_error`).
    pub fn take_error(&self) -> Option<String> {
        lock(&self.last_error).take()
    }

    /// Nombre de documents indexés (après application de la file).
    pub fn doc_count(&self) -> u64 {
        self.flush(FLUSH_TIMEOUT);
        lock(&self.index).as_ref().map_or(0, |ix| ix.doc_count())
    }

    /// Recherche tantivy (avec plages à surligner), après application de la file.
    /// Erreur : message lisible (index arrêté ou erreur tantivy).
    pub fn search_hits(
        &self,
        query: &str,
        limit: usize,
    ) -> Result<Vec<note_search::SearchHit>, String> {
        self.flush(FLUSH_TIMEOUT);
        let index = lock(&self.index)
            .clone()
            .ok_or_else(|| "indexeur arrêté".to_string())?;
        index.search(query, limit).map_err(|e| e.to_string())
    }

    /// Applique la file, arrête le thread et libère l'index. Idempotent.
    pub fn shutdown(&self) {
        // Fermer le canal termine la boucle après les opérations restantes.
        drop(lock(&self.tx).take());
        if let Some(worker) = lock(&self.worker).take() {
            let _ = worker.join();
        }
        drop(lock(&self.index).take());
    }

    #[cfg(test)]
    fn inject_panic(&self) {
        self.send(Op::Panic);
    }
}

impl Drop for TantivyIndexer {
    fn drop(&mut self) {
        self.shutdown();
    }
}

fn panic_message(p: &(dyn std::any::Any + Send)) -> String {
    p.downcast_ref::<&str>()
        .map(|s| (*s).to_string())
        .or_else(|| p.downcast_ref::<String>().cloned())
        .unwrap_or_else(|| "panique".into())
}

fn worker_loop(
    index: &dyn IndexBackend,
    rx: &Receiver<Op>,
    slot: &Mutex<RebuildSlot>,
    report: &ErrorCallback,
) {
    while let Ok(first) = rx.recv() {
        let mut batch = vec![first];
        let deadline = Instant::now() + COALESCE;
        while batch.len() < MAX_BATCH && !matches!(batch.last(), Some(Op::Flush(_))) {
            let wait = deadline.saturating_duration_since(Instant::now());
            match rx.recv_timeout(wait) {
                Ok(op) => batch.push(op),
                Err(RecvTimeoutError::Timeout | RecvTimeoutError::Disconnected) => break,
            }
        }
        // Une demande de vidage se fait répondre sans attendre la fenêtre : on
        // récupère quand même ce qui est déjà en file.
        while batch.len() < MAX_BATCH {
            match rx.try_recv() {
                Ok(op) => batch.push(op),
                Err(_) => break,
            }
        }
        match std::panic::catch_unwind(AssertUnwindSafe(|| apply_batch(index, batch, slot))) {
            Ok(errors) if errors.is_empty() => {}
            Ok(errors) => {
                let more = if errors.len() > 1 {
                    format!(" (+{} autre(s))", errors.len() - 1)
                } else {
                    String::new()
                };
                report(format!("index de recherche : {}{more}", errors[0]));
            }
            // Les demandes de vidage du lot sont abandonnées : leurs attentes
            // se terminent aussitôt (canal fermé).
            Err(p) => report(format!(
                "index de recherche : panique du thread d'indexation ({})",
                panic_message(&*p)
            )),
        }
    }
}

/// Applique un lot au mieux ; renvoie les erreurs rencontrées.
fn apply_batch(index: &dyn IndexBackend, batch: Vec<Op>, slot: &Mutex<RebuildSlot>) -> Vec<String> {
    let mut rebuild: Option<HashMap<Uuid, Doc>> = None;
    // Dernier état connu par id : `Some` = upsert, `None` = suppression.
    let mut pending: HashMap<Uuid, Option<Doc>> = HashMap::new();
    let mut acks = Vec::new();
    for op in batch {
        match op {
            Op::Rebuild(seq) => {
                let mut s = lock(slot);
                // Marqueur périmé : un rebuild plus récent suit dans la file.
                if s.seq == seq
                    && let Some(docs) = s.docs.take()
                {
                    rebuild = Some(docs.into_iter().map(|d| (d.id, d)).collect());
                    pending.clear();
                }
            }
            Op::Upsert(d) => match &mut rebuild {
                Some(all) => {
                    all.insert(d.id, d);
                }
                None => {
                    pending.insert(d.id, Some(d));
                }
            },
            Op::Remove(id) => match &mut rebuild {
                Some(all) => {
                    all.remove(&id);
                }
                None => {
                    pending.insert(id, None);
                }
            },
            Op::Flush(ack) => acks.push(ack),
            #[cfg(test)]
            Op::Panic => panic!("panique de test"),
        }
    }
    let mut errors = Vec::new();
    if let Some(all) = rebuild {
        let docs: Vec<_> = all.into_values().collect();
        if let Err(e) = index.rebuild(&docs) {
            errors.push(format!("reconstruction : {e}"));
        }
    }
    let mut upserts = Vec::new();
    let mut removals = Vec::new();
    for (id, doc) in pending {
        match doc {
            Some(d) => upserts.push(d),
            None => removals.push(id),
        }
    }
    if !upserts.is_empty() && index.upsert_many(&upserts).is_err() {
        // Un élément fautif ne doit pas faire perdre les autres : un par un.
        for d in &upserts {
            if let Err(e) = index.upsert(d) {
                errors.push(format!("{} : {e}", d.relative_path));
            }
        }
    }
    for id in removals {
        if let Err(e) = index.remove(id) {
            errors.push(format!("suppression de {id} : {e}"));
        }
    }
    for ack in acks {
        let _ = ack.send(());
    }
    errors
}

fn to_search_doc(d: &IndexDoc) -> Doc {
    Doc {
        id: d.id,
        title: d.title.clone(),
        relative_path: d.relative_path.clone(),
        content: d.content.clone(),
    }
}

fn stopped() -> CoreError {
    CoreError::Search("indexeur arrêté".into())
}

impl SearchIndexer for TantivyIndexer {
    fn upsert(&self, doc: &IndexDoc) -> Result<(), CoreError> {
        if self.send(Op::Upsert(to_search_doc(doc))) {
            Ok(())
        } else {
            Err(stopped())
        }
    }

    fn remove(&self, id: Uuid) -> Result<(), CoreError> {
        if self.send(Op::Remove(id)) {
            Ok(())
        } else {
            Err(stopped())
        }
    }

    /// Appelé par le store à chaque (re)chargement : l'index est toujours
    /// réaligné sur le disque, ce qui couvre l'index neuf ou vidé alors que le
    /// workspace a des pages, et les modifications faites app fermée.
    fn rebuild(&self, docs: &[IndexDoc]) -> Result<(), CoreError> {
        let docs: Vec<Doc> = docs.iter().map(to_search_doc).collect();
        // Numéro + instantané + marqueur sous le même verrou : l'ordre des
        // marqueurs dans la file suit celui des numéros.
        let mut s = lock(&self.slot);
        s.seq += 1;
        s.docs = Some(docs);
        let seq = s.seq;
        if self.send(Op::Rebuild(seq)) {
            Ok(())
        } else {
            s.docs = None;
            Err(stopped())
        }
    }

    fn search(&self, query: &str, limit: usize) -> Result<Vec<SearchHit>, CoreError> {
        Ok(self
            .search_hits(query, limit)
            .map_err(CoreError::Search)?
            .into_iter()
            .map(|h| SearchHit {
                id: h.id,
                title: h.title,
                relative_path: h.relative_path,
                snippet: h.snippet,
                score: h.score,
            })
            .collect())
    }
}

/// Résultat de l'ouverture de l'index d'un workspace.
#[derive(Debug)]
pub struct OpenedIndex {
    /// `None` : recherche de repli du store (sous-chaîne), sans index.
    pub index: Option<Arc<SearchIndex>>,
    /// Message à remonter au front (`store-warning`) quand l'index est indisponible.
    pub warning: Option<String>,
}

/// Tentatives sur `Locked` : l'index d'un workspace qu'on vient de fermer peut
/// encore être tenu un court instant.
const LOCK_RETRIES: u32 = 5;
const LOCK_RETRY_DELAY: Duration = Duration::from_millis(100);

/// Ouvre (ou crée) `<root>/.note/search-index`.
///
/// - verrouillé (autre instance de l'app) → quelques essais, puis pas d'index
///   et message explicite ;
/// - autre erreur → on retente une fois après avoir effacé le dossier (index
///   corrompu ; il sera reconstruit), puis repli sans index.
///
/// Le remplissage n'est pas fait ici : `FsPageStore::open_with` appelle
/// `SearchIndexer::rebuild` à chaque (re)chargement.
pub fn open_index(root: &Path) -> OpenedIndex {
    let dir = index_dir(root);
    let mut attempt = 0;
    let first = loop {
        match SearchIndex::open(&dir) {
            Ok(ix) => {
                return OpenedIndex {
                    index: Some(Arc::new(ix)),
                    warning: None,
                };
            }
            Err(SearchError::Locked { .. }) if attempt + 1 < LOCK_RETRIES => {
                attempt += 1;
                std::thread::sleep(LOCK_RETRY_DELAY);
            }
            Err(SearchError::Locked { .. }) => {
                return OpenedIndex {
                    index: None,
                    warning: Some(
                        "L'index de recherche est utilisé par une autre instance de NoteApp : \
                         recherche simplifiée (sans index) pour ce workspace."
                            .into(),
                    ),
                };
            }
            Err(e) => break e,
        }
    };
    let _ = std::fs::remove_dir_all(&dir);
    match SearchIndex::open(&dir) {
        Ok(ix) => OpenedIndex {
            index: Some(Arc::new(ix)),
            warning: None,
        },
        Err(e) => OpenedIndex {
            index: None,
            warning: Some(format!(
                "Index de recherche indisponible ({first} ; nouvel essai : {e}) : recherche simplifiée."
            )),
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn doc(id: Uuid, title: &str, content: &str) -> IndexDoc {
        IndexDoc {
            id,
            title: title.into(),
            relative_path: format!("{title}.md"),
            content: content.into(),
        }
    }

    fn ids(indexer: &TantivyIndexer, q: &str) -> Vec<Uuid> {
        let mut v: Vec<Uuid> = indexer
            .search(q, 10)
            .unwrap()
            .into_iter()
            .map(|h| h.id)
            .collect();
        v.sort();
        v
    }

    #[test]
    fn queued_ops_are_coalesced_and_flushed() {
        let ix = Arc::new(SearchIndex::open_in_ram().unwrap());
        let indexer = TantivyIndexer::spawn(Arc::clone(&ix), None);
        let (a, b, c) = (Uuid::new_v4(), Uuid::new_v4(), Uuid::new_v4());
        indexer
            .rebuild(&[doc(a, "Alpha", "pomme"), doc(b, "Beta", "poire")])
            .unwrap();
        indexer.upsert(&doc(c, "Gamma", "pomme verte")).unwrap();
        indexer.remove(b).unwrap();
        indexer.upsert(&doc(a, "Alpha", "cerise")).unwrap();
        assert!(indexer.flush(Duration::from_secs(5)));
        assert_eq!(indexer.doc_count(), 2);
        assert_eq!(ids(&indexer, "pomme"), vec![c]);
        assert_eq!(ids(&indexer, "cerise"), vec![a]);
        assert!(indexer.take_error().is_none());
        indexer.shutdown();
        assert!(
            indexer.upsert(&doc(a, "A", "x")).is_err(),
            "arrêté : refuse"
        );
        assert!(!indexer.flush(Duration::from_millis(10)));
        // Seul le test garde encore l'index.
        assert_eq!(Arc::strong_count(&ix), 1);
    }

    /// Non-régression A5 : ordre Rebuild/Upsert et fusion des rebuilds.
    #[test]
    fn rebuild_ordering_and_merging() {
        let indexer = TantivyIndexer::spawn(Arc::new(SearchIndex::open_in_ram().unwrap()), None);
        let (a, b, c) = (Uuid::new_v4(), Uuid::new_v4(), Uuid::new_v4());
        // Upsert antérieur au rebuild (qui ne le contient pas) : le rebuild gagne.
        indexer.upsert(&doc(c, "Gamma", "ancien")).unwrap();
        indexer.rebuild(&[doc(a, "Alpha", "vieux")]).unwrap();
        // Upsert postérieur : il gagne sur l'instantané.
        indexer.upsert(&doc(a, "Alpha", "neuf")).unwrap();
        assert!(indexer.flush(Duration::from_secs(5)));
        assert_eq!(ids(&indexer, "neuf"), vec![a]);
        assert!(ids(&indexer, "vieux").is_empty());
        assert!(ids(&indexer, "ancien").is_empty());

        // Plusieurs rebuilds en attente : seul le dernier compte, et un seul
        // instantané est gardé en mémoire.
        for i in 0..50 {
            let content = if i == 49 {
                "girafe".to_string()
            } else {
                format!("obsolete n{i}")
            };
            indexer.rebuild(&[doc(b, "Beta", &content)]).unwrap();
            assert!(
                lock(&indexer.slot)
                    .docs
                    .as_ref()
                    .is_none_or(|d| d.len() == 1)
            );
        }
        indexer.upsert(&doc(c, "Gamma", "après")).unwrap();
        assert!(indexer.flush(Duration::from_secs(5)));
        assert_eq!(indexer.doc_count(), 2);
        assert_eq!(ids(&indexer, "girafe"), vec![b]);
        assert!(ids(&indexer, "obsolete").is_empty());
        assert_eq!(ids(&indexer, "après"), vec![c]);
    }

    /// Non-régression A5 : une panique est signalée et le thread continue.
    #[test]
    fn panic_is_reported_and_worker_survives() {
        let errors = Arc::new(Mutex::new(Vec::<String>::new()));
        let sink = Arc::clone(&errors);
        let on_error: ErrorCallback = Arc::new(move |m| lock(&sink).push(m));
        let indexer = TantivyIndexer::spawn(
            Arc::new(SearchIndex::open_in_ram().unwrap()),
            Some(on_error),
        );
        indexer.inject_panic();
        // Le lot de la panique est perdu (son attente se termine aussitôt).
        let _ = indexer.flush(Duration::from_secs(5));
        let a = Uuid::new_v4();
        indexer.upsert(&doc(a, "Alpha", "survie")).unwrap();
        assert!(indexer.flush(Duration::from_secs(5)));
        assert_eq!(ids(&indexer, "survie"), vec![a], "le thread tourne encore");
        let errs = lock(&errors).clone();
        assert!(errs.iter().any(|e| e.contains("panique")), "{errs:?}");
    }

    /// Index factice qui refuse un document précis.
    struct Flaky {
        bad: Uuid,
        applied: Mutex<Vec<Uuid>>,
        removed: Mutex<Vec<Uuid>>,
    }

    impl IndexBackend for Flaky {
        fn rebuild(&self, docs: &[Doc]) -> Result<(), SearchError> {
            lock(&self.applied).extend(docs.iter().map(|d| d.id));
            Ok(())
        }
        fn upsert_many(&self, docs: &[Doc]) -> Result<(), SearchError> {
            if docs.iter().any(|d| d.id == self.bad) {
                return Err(SearchError::Poisoned);
            }
            lock(&self.applied).extend(docs.iter().map(|d| d.id));
            Ok(())
        }
        fn upsert(&self, doc: &Doc) -> Result<(), SearchError> {
            self.upsert_many(std::slice::from_ref(doc))
        }
        fn remove(&self, id: Uuid) -> Result<(), SearchError> {
            lock(&self.removed).push(id);
            Ok(())
        }
    }

    /// Non-régression A5 : un élément en erreur ne fait pas perdre le reste du lot.
    #[test]
    fn failing_item_does_not_drop_the_batch() {
        let (good1, bad, good2, gone) = (
            Uuid::new_v4(),
            Uuid::new_v4(),
            Uuid::new_v4(),
            Uuid::new_v4(),
        );
        let backend = Flaky {
            bad,
            applied: Mutex::default(),
            removed: Mutex::default(),
        };
        let d = |id| Doc {
            id,
            title: "t".into(),
            relative_path: format!("{id}.md"),
            content: "c".into(),
        };
        let slot = Mutex::new(RebuildSlot::default());
        let errors = apply_batch(
            &backend,
            vec![
                Op::Upsert(d(good1)),
                Op::Upsert(d(bad)),
                Op::Upsert(d(good2)),
                Op::Remove(gone),
            ],
            &slot,
        );
        assert_eq!(errors.len(), 1, "{errors:?}");
        let mut applied = lock(&backend.applied).clone();
        applied.sort();
        let mut expected = vec![good1, good2];
        expected.sort();
        assert_eq!(applied, expected);
        assert_eq!(*lock(&backend.removed), vec![gone]);
    }

    #[test]
    fn shutdown_releases_the_writer_lock() {
        let tmp = tempfile::tempdir().unwrap();
        let opened = open_index(tmp.path());
        let indexer = TantivyIndexer::spawn(opened.index.unwrap(), None);
        indexer.upsert(&doc(Uuid::new_v4(), "A", "b")).unwrap();
        drop(indexer);
        let again = open_index(tmp.path());
        assert!(again.warning.is_none(), "{:?}", again.warning);
        assert_eq!(
            again.index.unwrap().doc_count(),
            1,
            "file appliquée avant l'arrêt"
        );
    }
}
