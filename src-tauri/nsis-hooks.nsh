; Hooks de l'installateur NSIS (tauri.conf.json -> bundle.windows.nsis.installerHooks).
;
; Le modèle NSIS de Tauri garde HKCU\Software\<publisher>\<productName>
; (dossier d'installation mémorisé, langue) après une désinstallation, sauf si
; la case « supprimer les données » est cochée, ce qu'une désinstallation
; silencieuse (/S) ne fait jamais. On retire cette clé, et la clé de l'éditeur
; si elle est vide. Rien d'autre : la configuration (%APPDATA% et
; %LOCALAPPDATA%\com.noteapp.desktop) et les workspaces ne sont pas touchés.
; Pas pendant une mise à jour (/UPDATE) : l'installateur réécrit la clé ensuite.

!macro NSIS_HOOK_POSTUNINSTALL
  ${If} $UpdateMode <> 1
    DeleteRegKey SHCTX "${MANUPRODUCTKEY}"
    DeleteRegKey HKCU "${MANUPRODUCTKEY}"
    DeleteRegKey /ifempty SHCTX "${MANUKEY}"
    DeleteRegKey /ifempty HKCU "${MANUKEY}"
  ${EndIf}
!macroend
