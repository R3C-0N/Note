; Hooks de l'installateur NSIS (tauri.conf.json -> bundle.windows.nsis.installerHooks).
;
; 1. « Ouvrir avec » (mode fichier simple, docs/decisions-2026-12-16-fichier-simple.md
;    § 1) : Note est proposé pour les .md et .txt SANS devenir le programme par
;    défaut. `bundle.fileAssociations` n'est pas utilisé : son modèle NSIS écrit
;    la valeur par défaut de `Software\Classes\.md`. Ici, seulement des classes
;    propres à Note (Note.md, Note.txt), une valeur dans
;    `.<ext>\OpenWithProgids` et `Applications\<exe>` ; la valeur par défaut des
;    extensions n'est jamais touchée. SHCTX = HKCU en installation par utilisateur.
;
; 2. Le modèle NSIS de Tauri garde HKCU\Software\<publisher>\<productName>
;    (dossier d'installation mémorisé, langue) après une désinstallation, sauf si
;    la case « supprimer les données » est cochée, ce qu'une désinstallation
;    silencieuse (/S) ne fait jamais. On retire cette clé, et la clé de l'éditeur
;    si elle est vide. La configuration (%APPDATA% et
;    %LOCALAPPDATA%\com.noteapp.desktop) et les workspaces ne sont pas touchés.
;
; Pas pendant une mise à jour (/UPDATE) pour la désinstallation : l'installateur
; réécrit ensuite les mêmes clés.

!macro NOTE_OPEN_WITH_ADD EXT DESC
  WriteRegStr SHCTX "Software\Classes\Note.${EXT}" "" "${DESC}"
  WriteRegStr SHCTX "Software\Classes\Note.${EXT}\DefaultIcon" "" "$INSTDIR\${MAINBINARYNAME}.exe,0"
  WriteRegStr SHCTX "Software\Classes\Note.${EXT}\shell\open\command" "" '"$INSTDIR\${MAINBINARYNAME}.exe" "%1"'
  WriteRegStr SHCTX "Software\Classes\.${EXT}\OpenWithProgids" "Note.${EXT}" ""
  WriteRegStr SHCTX "Software\Classes\Applications\${MAINBINARYNAME}.exe\SupportedTypes" ".${EXT}" ""
!macroend

!macro NOTE_OPEN_WITH_REMOVE EXT
  DeleteRegKey SHCTX "Software\Classes\Note.${EXT}"
  ; Seulement la valeur de Note : la clé .<ext> et ses autres valeurs restent.
  DeleteRegValue SHCTX "Software\Classes\.${EXT}\OpenWithProgids" "Note.${EXT}"
!macroend

!macro NSIS_HOOK_POSTINSTALL
  !insertmacro NOTE_OPEN_WITH_ADD "md" "Document Markdown"
  !insertmacro NOTE_OPEN_WITH_ADD "markdown" "Document Markdown"
  !insertmacro NOTE_OPEN_WITH_ADD "txt" "Document texte"
  WriteRegStr SHCTX "Software\Classes\Applications\${MAINBINARYNAME}.exe" "FriendlyAppName" "${PRODUCTNAME}"
  WriteRegStr SHCTX "Software\Classes\Applications\${MAINBINARYNAME}.exe\shell\open\command" "" '"$INSTDIR\${MAINBINARYNAME}.exe" "%1"'
  ; SHCNE_ASSOCCHANGED : l'Explorateur relit les associations.
  System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0, p 0, p 0)'
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  ${If} $UpdateMode <> 1
    !insertmacro NOTE_OPEN_WITH_REMOVE "md"
    !insertmacro NOTE_OPEN_WITH_REMOVE "markdown"
    !insertmacro NOTE_OPEN_WITH_REMOVE "txt"
    DeleteRegKey SHCTX "Software\Classes\Applications\${MAINBINARYNAME}.exe"
    System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0, p 0, p 0)'
    DeleteRegKey SHCTX "${MANUPRODUCTKEY}"
    DeleteRegKey HKCU "${MANUPRODUCTKEY}"
    DeleteRegKey /ifempty SHCTX "${MANUKEY}"
    DeleteRegKey /ifempty HKCU "${MANUKEY}"
  ${EndIf}
!macroend
