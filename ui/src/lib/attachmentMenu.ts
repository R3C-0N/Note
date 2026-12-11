// Menu contextuel d'une pièce jointe de l'arbre (lot 5b, décision 29) : « Ouvrir »
// (seulement si l'extension est dans la liste blanche) et « Afficher dans
// l'Explorateur » en tête, puis renommer / déplacer / supprimer.
import type { AttachmentInfo } from "./api";

export interface AttachmentMenuItem {
  label: string;
  action?: () => void;
  danger?: boolean;
  separator?: boolean;
  submenu?: { label: string; depth: number; action: () => void }[];
}

export interface AttachmentMenuActions {
  open: () => void;
  reveal: () => void;
  rename: () => void;
  remove: () => void;
  moveTargets: NonNullable<AttachmentMenuItem["submenu"]>;
}

export function attachmentMenu(info: AttachmentInfo, a: AttachmentMenuActions): AttachmentMenuItem[] {
  const items: AttachmentMenuItem[] = [];
  if (info.canOpen) items.push({ label: "Ouvrir", action: a.open });
  items.push(
    { label: "Afficher dans l'Explorateur", action: a.reveal },
    { separator: true, label: "" },
    { label: "Renommer…", action: a.rename },
    { label: "Déplacer vers", submenu: a.moveTargets },
    { separator: true, label: "" },
    { label: "Supprimer…", danger: true, action: a.remove },
  );
  return items;
}
