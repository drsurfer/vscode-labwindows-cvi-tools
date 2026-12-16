# LabWindows/CVI Multi-Version Pre-Release Test Suite

Suite end-to-end **on-demand** pensata per validare l'estensione prima di una release su tutte le versioni NI LabWindows/CVI installate (`2015`, `2017`, `2019`, `2020`, `2026`). Non fa parte di `npm test` (eseguito ad ogni modifica e in GitHub Actions CI).

## Fixture Richieste (`test-fixtures/`)
Per ogni versione `YYYY` (`2015`, `2017`, `2019`, `2020`, `2026`) devono essere presenti i 4 progetti ufficiali generati dai rispettivi IDE NI, senza cartelle di artefatti (`cvibuild.*`, `cvicomments.*`, `.build*`, `msvc/`, `msvc64/`):
- `test-fixtures/exe_YYYY/` — Applicazione GUI
- `test-fixtures/con_YYYY/` — Applicazione Console (`Create Console Application = True`)
- `test-fixtures/dll_YYYY/` — Dynamic Link Library (`.dll` + import `.lib` con export `Hello`)
- `test-fixtures/lib_YYYY/` — Static Library (`.lib`)

## Cosa Verifica la Suite
Per ogni versione installata:
1. **Discovery & IntelliSense:** rilevamento toolchain NI (`compile.exe`, `clang.exe`, `cvilink.exe`, `rc.exe`), `resolveCviVersionProfile`, generazione `c_cpp_properties.json`.
2. **Matrice Build (`4 target × 2 motori × tutte le configurazioni del .prj`):**
   - Compilazione completa con **Ninja** e con **Legacy `compile.exe`** su `Debug`, `Release`, `Debug64`, `Release64` (e qualsiasi custom config presente).
   - Controllo incrementale Ninja (`no work to do`).
   - Verifica architettura PE/COFF (32-bit `0x014c` vs 64-bit `0x8664`), sottosistema PE (`GUI = 2` vs `Console = 3`), import `.lib` con simbolo `Hello` (`dll_YYYY`) e copia canonica `msvc`/`msvc64` (`lib_YYYY`).
   - Esecuzione reale dei binari Release GUI e di tutte le build Console (`--ok` → exit `0`, senza argomenti → exit `1` + `usage:`).
3. **Debug GDB / DWARF / Resource Tracking:**
   - Su `exe_YYYY` (`Debug` e `Debug64`, Ninja e `compile.exe`): `enableDwarfSymbols`, `F11` step-into su puntatore a funzione, Watch variabili (`int`, `double`, `struct`, array, `static`), `DebugPrintf`, Resource Tracking live/exit (zero phantom leak 51/65 byte + rilevamento leak intenzionale), dump multi-thread (`scheduler-locking on`), runtime error traps (`cvi_install_runtime_traps`) senza dialog modali.
   - Su `con_YYYY` (`Debug` e `Debug64`, Ninja): breakpoint su `main`, ispezione `argc`, uscita pulita.

## Comandi di Esecuzione
- **Suite completa (tutte le 5 versioni):**
  ```pwsh
  npm run test:release
  ```
- **Singola versione o sottoinsieme (es. sola release di riferimento 2020):**
  ```pwsh
  $env:CVI_RELEASE_VERSIONS = "2020"; npm run test:release
  Remove-Item Env:CVI_RELEASE_VERSIONS
  ```
