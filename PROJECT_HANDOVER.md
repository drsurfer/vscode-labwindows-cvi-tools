# PROJECT HANDOVER: LabWindows/CVI Tools for Visual Studio Code
## Recap Tecnico, Analisi Architetturale e Post-Mortem di Sviluppo

> **Versione Progetto:** `0.0.51` (Consolidato in `PROJECT_ROADBOOK.md` - Novembre 2026)  
> **Target:** Sviluppo, manutenzione ed evoluzione dell'estensione VS Code per National Instruments LabWindows™/CVI™  
> **Scopo del Documento:** Fornire a un subentrante o a una nuova sessione di refactoring una panoramica esaustiva dell'architettura interna, delle soluzioni ingegneristiche ai problemi critici Win32/GDB/Ninja/CVI, degli errori da non ripetere e della roadmap dei debiti tecnici aggiornata alla release v0.0.50.

---

## 1. Architettura e Stato Attuale (v0.0.50)

### 1.1 Panoramica Generale dell'Estensione
L'estensione `labwindows-cvi-tools` (versione **0.0.50**) costituisce un ambiente di sviluppo integrato completo per progetti ANSI C sviluppati per l'ecosistema **National Instruments LabWindows™/CVI™**. L'estensione supera i limiti storici dell'IDE proprietario NI (CVI 2013..2020+) permettendo di gestire workspace (`.cws`) e progetti (`.prj`), offrendo una duplice pipeline di build (motore discreto ultraveloce con **Ninja** affiancato al driver legacy **Compile.exe** con logging pulito stile NI IDE nel canale primario e trace approfondito separato), un'infrastruttura completa di esecuzione delle **Build Steps** con espansione nativa delle macro CVI, una toolchain nativa pre-bundled (`bin/toolchain/`) che azzera i prerequisiti esterni, pulizia estesa configurabile via `.vscode/cvi-clean.json`, e un sottosistema avanzato di **Native Debugging (GDB/DWARF 4)** con intercettazione di memory leak, errori di runtime, telemetria dei thread kernel Win32 e sidebar Run and Debug snella con pulsante singolo Debug dinamico.

```
┌─────────────────────────────────────────────────────────────────────────────┐
│ Visual Studio Code Client Host (TypeScript / Extension API)                 │
│                                                                             │
│  [Activity Bar & Sidebars]                                                  │
│   ├── CVI Workspace Explorer (cviTreeProvider.ts)                           │
│   │    └── Bitness Annotation .lib (32/64 bit via COFF Header Inspection)   │
│   ├── CVI Actions (quickActionsView.ts: Build & Run TreeView Hierarchy)     │
│   ├── Outline & Symbols (cviFileSymbolsProvider.ts - PlatformIO style)      │
│   ├── Library Explorer (jcLibEmbedded.ts)                                   │
│   ├── Resource Tracking View (cviResourceTreeProvider.ts)                   │
│   └── Process Threads [Experimental] (cviThreadTreeProvider.ts)             │
│                                                                             │
│  [Editor & Core Services]                                                   │
│   ├── Encoding & Sanitizer (cviEncodingService.ts - Windows-1252/ANSI)      │
│   ├── Project Model & Serialization (cviParser.ts, iniDocument.ts)          │
│   ├── IntelliSense Bridge (cviCppToolsService.ts)                           │
│   ├── Configs Manager (cviConfigurationService.ts)                          │
│   ├── Prerequisites & CVI Doctor (cviPrerequisitesService.ts)               │
│   └── Macro Expansion & Environment (cviMacroService.ts - 16 CVI Macros)    │
└──────────────┬───────────────────────────────┬──────────────────────────────┘
               │                               │
               ▼                               ▼
┌──────────────────────────────────────────────┐ ┌────────────────────────────┐
│ Build Subsystem (Dual Engine Architecture)   │ │ Debug & Telemetry Engine   │
│                                              │ │                            │
│ 1. Discrete Ninja Engine                     │ │ • DAP Interceptor          │
│    (cviNinjaGenerator.ts,                    │ │   (cppdbg / MIEngine)      │
│     cviDiscreteBuildService.ts)              │ │ • Post-Build DWARF Hook    │
│    - Drives: clang.exe -cc1, rc.exe, cvilink │ │   (objcopy.exe section fix)│
│    - Incremental deps (deps = gcc)           │ │ • Exit Leaks Trapper       │
│    - Multi-core parallelism (-j <N>)         │ │   (CloseCVIRTE & ret main) │
│    - .build/ intermediate isolation          │ │ • Runtime Error Pop Interc.│
│    - Function Panel (.fp) recursive resolver │ │   (GDB frame return bypass)│
│ 2. Legacy Compile.exe Driver                 │ │ • Kernel Telemetry Helper  │
│    (cviBuildService.ts)                      │ │   (bin/cvi_telemetry.exe)  │
│ 3. Build Steps Lifecycle Engine              │ │ • Debug Output Router      │
│    (cviBuildStepService.ts)                  │ │   (cviDebugOutputService)  │
│    - Custom, Pre-Build, Post-Build runner    │ └─────────────┬──────────────┘
│    - BuildStep.bat execution & drain logic   │               │
└──────────────────────┬───────────────────────┘               │
                       │                                       │
                       ▼                                       ▼
┌─────────────────────────────────────────────────────────────────────────────┐
│ Windows OS & Native Toolchain Boundary                                      │
│  - NI Toolchain: clang.exe -cc1, cvilink.exe, rc.exe, compile.exe, cvirte   │
│  - Build System: ninja.exe (1.10+)                                          │
│  - GNU Toolchain: gdb.exe, objcopy.exe (MinGW-w64 / WinLibs UCRT x64)        │
│  - Windows NT Kernel: NtQuerySystemInformation, VirtualAlloc, Win32 Threads │
└─────────────────────────────────────────────────────────────────────────────┘
```

### 1.2 Mappa Dettagliata dei Moduli e Componenti Chiave (v0.0.44)

| Modulo / File | Ruolo Architetturale e Novità fino alla v0.0.44 |
| :--- | :--- |
| [`src/extension.ts`](file:///C:/Users/carlo/.gemini/antigravity/worktrees/CVItools/generate_handover_user_manual/src/extension.ts) | Entry point (`activate`, `deactivate`). Registrazione comandi globali, lifecycle dei provider, status bar reattiva, inizializzazione del CVI Doctor e wiring dei servizi. |
| [`src/services/cviNinjaGenerator.ts`](file:///D:/Megaris/_VScode/CVItools/src/services/cviNinjaGenerator.ts) | **[Novità v0.0.31..v0.0.44]** Generatore del sistema di build discreto. Crea `build.ninja`, `CC_options.txt`, `CC_no_dep_options.txt`, `link_options.txt`, `manifest.xml` e `resources.in.rc`. Gestisce flag compiler defines (`/D`, `-D`), include paths, include forzati e parallelismo `-j`. |
| [`src/services/cviDiscreteBuildService.ts`](file:///D:/Megaris/_VScode/CVItools/src/services/cviDiscreteBuildService.ts) | **[Novità v0.0.31..v0.0.44]** Orchestratore del build discreto basato su Ninja. Esegue il toolchain discreto CVI (`clang`, `rc`, `cvilink`), isola gli intermedi in `.build/<Config>/`, governa il lifecycle dei build steps e la sincronizzazione deterministica delle librerie statiche (`.lib`). |
| [`src/services/cviBuildStepService.ts`](file:///D:/Megaris/_VScode/CVItools/src/services/cviBuildStepService.ts) | **[Novità v0.0.37..v0.0.43]** Motore di esecuzione delle Build Steps (Custom, Pre-Build, Post-Build). Genera script batch dedicati (`BuildStep.bat`, `<step>.bat`), inietta le variabili d'ambiente nel processo, drena l'output asincrono e gestisce la cancellazione con `taskkill /T /F`. |
| [`src/services/cviMacroService.ts`](file:///D:/Megaris/_VScode/CVItools/src/services/cviMacroService.ts) | **[Novità v0.0.37..v0.0.41]** Risolutore centralizzato di tutte le 16 macro speciali di CVI (`%CVIDIR%`, `%CVIPROJDIR%`, `%CVIPROJNAME%`, `%CVIPROJPATH%`, `%CVITARGETDIR%`, `%CVITARGETNAME%`, `%CVITARGETPATH%`, `%CVIBUILDCONFIG%`, `%CVIBUILDENGINE%`, `%CVIVXIPNPDIR%`, `%CVIIVIDIR%`, `%CVIWINDIR%`, `%CVISYSDIR%`, `%CVIPUBDOCSDIR%`, `%CVISHAREDDIR%`, `%CVITARGETFILEVER%`, `%CVITARGETPRODVER%`). |
| [`src/services/cviPrerequisitesService.ts`](file:///D:/Megaris/_VScode/CVItools/src/services/cviPrerequisitesService.ts) | **[Novità v0.0.31..v0.0.34]** "CVI Doctor". Analisi diagnostica dei prerequisiti di sistema all'avvio (CVI installations, discrete tools, Ninja, GDB 32/64 bit, objcopy, cpptools) con procedura di download e installazione 1-click di Ninja e tool mancanti. |
| [`src/services/cviDebugOutputService.ts`](file:///D:/Megaris/_VScode/CVItools/src/services/cviDebugOutputService.ts) | **[Novità v0.0.28..v0.0.30]** Canale dedicato "LabWindows/CVI Debug Output". Cattura e decodifica `DebugPrintf(...)` e `OutputDebugString(...)` dai record DAP/GDB MI, filtrando completamente il rumore di GDB (banner, copyright, trap stop). |
| [`src/services/cviBuildService.ts`](file:///C:/Users/carlo/.gemini/antigravity/worktrees/CVItools/generate_handover_user_manual/src/services/cviBuildService.ts) | Driver di compilazione monolitico legacy (`compile.exe`), gestione del file `.log` di CVI, preparazione delle configurazioni di debug GDB e relative trap. |
| [`src/services/cviWorkspaceService.ts`](file:///C:/Users/carlo/.gemini/antigravity/worktrees/CVItools/generate_handover_user_manual/src/services/cviWorkspaceService.ts) | Gestione dell'albero del workspace, cartelle virtuali, esclusione/inclusione file, gestione deterministica delle librerie (`.lib`) Debug/Release e conversione bitness `/msvc/` $\leftrightarrow$ `/msvc64/`. |
| [`src/model/cviParser.ts`](file:///C:/Users/carlo/.gemini/antigravity/worktrees/CVItools/generate_handover_user_manual/src/model/cviParser.ts) | Parser e serializzatore `.prj` e `.cws` a fedeltà 100%. Gestione di tutte le sezioni, warning catalog, build actions multi-linea, version info e backup atomici con `.tmp`. |
| [`src/model/iniDocument.ts`](file:///C:/Users/carlo/.gemini/antigravity/worktrees/CVItools/generate_handover_user_manual/src/model/iniDocument.ts) | Parser INI con preservazione dell'ordine esatto delle chiavi tramite `replaceKeyLines`. |
| [`src/services/cviGdbDebugService.ts`](file:///C:/Users/carlo/.gemini/antigravity/worktrees/CVItools/generate_handover_user_manual/src/services/cviGdbDebugService.ts) | Individuazione GDB/objcopy, ridenominazione sezioni DWARF PE (.db_* -> .debug_*) in < 100 ms, disassemblaggio di `main` per identificare l'indirizzo della `ret`. |
| [`src/services/cviResourceTrackerService.ts`](file:///C:/Users/carlo/.gemini/antigravity/worktrees/CVItools/generate_handover_user_manual/src/services/cviResourceTrackerService.ts) | Gestione del buffer kernel `VirtualAlloc` anti-phantom leak, scheduler-locking per prevenire heap corruption, trap silent a fine esecuzione e decorazione dell'editor per errori runtime. |
| [`src/services/cviThreadTrackerService.ts`](file:///C:/Users/carlo/.gemini/antigravity/worktrees/CVItools/generate_handover_user_manual/src/services/cviThreadTrackerService.ts) | Pilotaggio di `cvi_telemetry.exe`, cattura call stack DAP, congelamento notifiche tree ad 1 Hz per preservare i tooltip e auto-navigazione su codice utente in pausa debugger. |
| [`src/native/cvi_telemetry.c`](file:///C:/Users/carlo/.gemini/antigravity/worktrees/CVItools/generate_handover_user_manual/src/native/cvi_telemetry.c) | Helper nativo C per Windows NT API (`NtQuerySystemInformation`, `OpenThread`, `SuspendThread`, `ResumeThread`). Consumo CPU < 0.1%. |
| [`src/views/quickActionsView.ts`](file:///C:/Users/carlo/.gemini/antigravity/worktrees/CVItools/generate_handover_user_manual/src/views/quickActionsView.ts) | **[Aggiornato v0.0.35]** Riorganizzazione dell'Action TreeView su gerarchia pulita a due rami principali: **Build** e **Run**, speculare ai menu dell'IDE nativo CVI. |

---

## 2. Scelte Progettuali e Pattern Adopted

### 2.1 La Svolta del Motore Discreto: Da `compile.exe` a Ninja
Nelle prime versioni dell'estensione (v0.0.1..v0.0.23), la compilazione si basava unicamente sull'invocazione di `compile.exe`. Tale approccio presentava gravi limiti architetturali:
- `compile.exe` opera a "scatola chiusa", generando ed eseguendo batch temporanei opachi.
- Mancanza di compilazione parallela affidabile e frequente lock sul file di log temporaneo CVI.
- Ricompilazione ridondante di file già aggiornati per via di controlli di dipendenza lenti.

**La Soluzione (v0.0.31+): Motore Discreto con Ninja**
1. L'estensione pilota direttamente i binari nativi forniti da National Instruments:
   - `clang.exe -cc1` (il compilatore C Clang 3.3 interno di CVI).
   - `rc.exe` (il resource compiler per manifesto UAC, version info e icone).
   - `cvilink.exe` (il linker nativo CVI).
2. Generazione dinamica di `build.ninja` con regole esplicite `compile_c`, `compile_rc`, `link_target`.
3. Tracciamento nativo delle dipendenze dei file `.h` tramite `-dependency-file` e `-MT` (`deps = gcc`). Le ricompilazioni incrementali avvengono in decine di millisecondi.
4. Isolamento rigoroso degli artefatti intermedi nella cartella `.build/<Config>/` (es. `.build/Debug64/`), evitando di sporcare le directory dei sorgenti con dozzine di file `.obj`.
5. Pieno supporto al parallelismo multi-core con il flag `-j <N>`, tarato sul numero di core fisici/logici rilevati da `os.cpus().length`.
6. Convivenza pacifica: l'utente può passare da Ninja a Compile.exe con un semplice clic nel pannello *Build Options*.

### 2.2 Gestione Automatica e Deterministica delle Librerie (`.lib`)
Uno dei punti di attrito più frequenti nei progetti LabWindows/CVI è la gestione delle librerie statiche quando si passa tra Debug e Release, o tra 32-bit e 64-bit.
Nelle versioni v0.0.42..v0.0.44 è stata introdotta un'automazione pervasiva:

1. **Auto Debug Libraries (Debug vs Release):**
   - In modalità Debug (`debug`, `debug64`, o config personalizzate non-release), l'estensione attiva automaticamente (`Exclude = False`) i file con suffisso `_debug.lib` ed esclude (`Exclude = True`) le controparti di release.
   - In modalità Release (`release`, `release64`), la logica si inverte.
   - Le librerie di terze parti prive di controparte `_debug` non vengono mai escluse per errore.
2. **Conversione Automatica Path Bitness (`/msvc/` $\leftrightarrow$ `/msvc64/`):**
   - Quando l'utente seleziona un target a 64-bit (o avvia un batch build per configurazioni x64), tutti i percorsi delle librerie contenenti `/msvc/` o `\msvc\` vengono convertiti al volo in `/msvc64/`, e viceversa quando si passa a 32-bit.
3. **Ispezione Binaria degli Header COFF per la TreeView:**
   - La TreeView non si limita a dedurre l'architettura dal nome del file: esamina i primi byte del file `.lib` per verificare la firma di archivio (`!<arch>\n`) e la Machine COFF (`0x8664` per AMD64, `0x014c` per i386).
   - Nell'albero di progetto compare l'etichetta `(32 bit)` o `(64 bit)` accanto al nome della libreria, esattamente come nell'IDE CVI.
4. **Protezione da Corruzione con Flush e Retry:**
   - La copia delle librerie compilate in `msvc/` o `msvc64/` avviene tramite comando binario atomico (`cmd.exe /d /c copy /y /b`), protetto da `ensureLibraryFlushedAndValid` con retry loop ed `fsyncSync` per evitare lock transitori di antivirus o dell'OS.

### 2.3 Risoluzione Ricorsiva degli Instrument Driver (`.fp`)
Le librerie e i driver di strumento in LabWindows/CVI si basano sui file Function Panel (`.fp`). In modalità Ninja:
- `cviNinjaGenerator.ts` esegue una scansione ricorsiva delle dipendenze binarie incapsulate nei file `.fp`.
- Se un file `.fp` (es. `toolbar.fp`) fa riferimento a moduli ausiliari (`cktoolbr.fp`, `inifile.fp`, `toolbox.fp`), l'estensione rintraccia automaticamente i file sorgente (`.c`), gli include (`.h`) e i precompilati (`.obj`/`.lib`) nelle cartelle SDK dell'installazione CVI attiva.
- Questo azzera gli storici errori di linking `unresolved external symbol` che si verificavano compilando all'esterno dell'IDE nativo.

### 2.4 Ciclo di Vita delle Build Steps e Macro a 16 Variabili
In LabWindows/CVI le azioni di build hanno una semantica temporale precisa:
- **Custom Build Actions:** Eseguite tassativamente *prima* del calcolo delle dipendenze.
- **Pre-Build Actions:** Eseguite *dopo* la verifica delle dipendenze e *solo se* il target necessita effettivamente di essere ricostruito (o su Rebuild esplicito).
- **Post-Build Actions:** Eseguite *esclusivamente se* la compilazione e il linking si sono conclusi con esito positivo (`exit code === 0`).

`cviBuildStepService.ts` genera per ciascun tipo un batch dedicato che inizializza la directory corrente su `%CVIPROJDIR%` e inietta nel processo figlio tutte le 16 variabili d'ambiente CVI, lasciando che sia `cmd.exe` a espanderle nativamente senza sostituzioni tramite espressioni regolari che potevano corrompere caratteri speciali.

---

## 3. Lezioni Apprese ed Errori da Non Ripetere (Do Not Do)

Questa sezione sintetizza le cause radice dei bug critici risolti nell'intero arco di sviluppo (fino a v0.0.44).

### 3.1 BUG CRITICO: Il 65-Byte Phantom Leak (GDB Infcall Memory Corruption)
- **Problema:** Ad ogni passo di debug (`F10`) o breakpoint, il Resource Tracker registrava un leak di esattamente 65 byte originato all'interno di `cvirte.dll`.
- **Causa Radice:** Per interrogare `__CVI_Resource_DumpToFile("path")`, GDB eseguiva una inferior call allocando la stringa del percorso nello heap del processo debuggato tramite `malloc()`. Poiché CVI traccia tutte le `malloc()`, scambiava il buffer interno di GDB per un'allocazione applicativa non liberata.
- **Soluzione Definitiva:** Allocazione una tantum del buffer via Windows NT Kernel API con `VirtualAlloc`:
  ```gdb
  set $cvi_buf = (char*)VirtualAlloc(0, 512, 0x1000, 4)
  set {char[52]}$cvi_buf = "C:/Users/.../cvi_res_dump.txt"
  call (int)__CVI_Resource_DumpToFile($cvi_buf)
  ```
- **DO NOT:** Non passare MAI stringhe letterali inline nelle espressioni GDB `call (...)` destinate a processi tracciati dal runtime CVI.

### 3.2 BUG CRITICO: Heap Corruption da Inferior Call su Thread Multipli
- **Problema:** Eseguendo il debug di codice multithread CVI (`CmtScheduleThreadPoolFunction`), dopo 3-4 stop a breakpoint l'applicazione andava in crash silenzioso per heap corruption (`0xc0000374`).
- **Causa Radice:** GDB tentava di valutare una funzione sincrona su un thread mentre un altro thread dell'applicazione scattava su un secondo breakpoint o avanzava nello scheduling.
- **Soluzione Definitiva:**
  1. Default di `labwindowsCvi.resourceTracking.autoRefreshOnBreakpoint` impostato a `false`.
  2. Invocazione di **Scheduler Locking** obbligatorio prima di qualsiasi chiamata inferenziale GDB:
     ```gdb
     -exec set scheduler-locking on
     # ... dump risorse ...
     -exec set scheduler-locking step
     ```
- **DO NOT:** Non eseguire mai inferior calls su applicazioni multithreading senza aver prima congelato lo scheduler di GDB.

### 3.3 BUG CRITICO: Corruzione delle Librerie Statiche `.lib` durante il Build
- **Problema:** Durante build paralleli o batch build, i file `.lib` generati risultavano talvolta di 0 byte o corrotti, causando errori irreversibili nei link successivi.
- **Causa Radice:** L'uso di cmdlet PowerShell (`Copy-Item`) o copie dirette subito dopo l'uscita di `cvilink.exe` entrava in collisione con i file lock dell'antivirus e con i buffer di scrittura del filesystem non ancora svuotati su disco.
- **Soluzione Definitiva (v0.0.42):**
  - Copia delegata al comando nativo binario Win32: `cmd.exe /d /c copy /y /b "$in" "$out"`.
  - Funzione `ensureLibraryFlushedAndValid`: loop con backoff esponenziale che chiama `fs.fsyncSync` e verifica il magic header COFF (`!<arch>\n`) prima di considerare valida la libreria.
- **DO NOT:** Non affidarsi a copie asincrone di file binari appena generati da un compilatore senza aver prima verificato la chiusura del file handle e la coerenza del magic header.

### 3.4 BUG CRITICO: Modal Error Popup bloccante al "Continue" nel Debugger
- **Problema:** Quando CVI rilevava un errore runtime (es. variabile non inizializzata via `_LocalsRuntimeCheck`), GDB intercettava l'errore su `ReportUPError`, ma quando lo sviluppatore premeva F5 (Continue), appariva la finestra di dialogo modale di Windows generata da CVI, bloccando l'esecuzione.
- **Causa Radice:** Riprendere l'esecuzione all'interno di `ReportUPError` consentiva al codice assembly originale della funzione di proseguire fino alla creazione del dialog Win32.
- **Soluzione Definitiva:** Forzatura dell'uscita anticipata dalla funzione tramite comando GDB `return`:
  ```gdb
  break ReportUPError
  commands
    silent
    printf "\n [LABWINDOWS/CVI RUN-TIME CHECK ERROR] Execution paused...\n"
    return
  end
  ```
  Il comando `return` effettua il pop immediato dello stack frame senza eseguire le istruzioni del corpo funzione, restituendo il controllo al codice utente come se si fosse premuto "Ignore".
- **DO NOT:** Non permettere mai a routine di diagnostica intercettate di portare a termine l'esecuzione naturale se contengono logica di visualizzazione finestre modali.

### 3.5 BUG CRITICO: Red Exception Box "Hit Breakpoint 3"
- **Problema:** L'editor di VS Code mostrava un riquadro rosso "Exception has occurred. Hit breakpoint 3" per breakpoint interni creati via script GDB.
- **Causa Radice:** MIEngine tratta qualsiasi ID di breakpoint non generato dall'interfaccia utente di VS Code come eccezione irreversibile.
- **Soluzione Definitiva:** Inserimento della proprietà MIEngine nella launch configuration:
  ```json
  {
    "unknownBreakpointHandling": "stop"
  }
  ```

---

## 4. Roadmap per il Riavvio (Messa a Fuoco & Refactoring)

### 4.1 Debiti Tecnici Attualmente Aperti

| Area / File | Criticità / Debito Tecnico | Rischio | Intervento Raccomandato |
| :--- | :--- | :--- | :--- |
| [`src/model/cviParser.ts`](file:///C:/Users/carlo/.gemini/antigravity/worktrees/CVItools/generate_handover_user_manual/src/model/cviParser.ts) | Il file supera le 2600 righe. Condensa parsing INI, logiche `.prj`, build actions, target settings e warning. | Elevato rischio di regressione durante le modifiche di serializzazione. | Decomporre in sottomoduli dedicati: `prjParser.ts`, `prjSerializer.ts`, `warningListSerializer.ts`. |
| [`src/services/cviBuildService.ts`](file:///C:/Users/carlo/.gemini/antigravity/worktrees/CVItools/generate_handover_user_manual/src/services/cviBuildService.ts) | Supera le 1660 righe; convive con `cviDiscreteBuildService.ts` condividendo parzialmente logiche di preparazione debug e interfaccia utente. | Ridondanza e manutenzione duplicata tra Compile.exe e Ninja. | Estrarre la logica comune di configurazione GDB e launch generation in una classe condivisa `CviDebugLauncherService`. |
| Debugging Nativo a 32-bit (x86) | Il trapping GDB su `ReportUPError` con `return` e l'estrazione messaggi da registri (`*(char**)($esp + 4)`) richiedono GDB per architettura i686. Attualmente il setup WinGet installa GDB x64. | Debug limitato o assente per target a 32-bit puri. | Integrare nella procedura di setup di `cviPrerequisitesService.ts` il download trasparente di GDB 32-bit per chi lavora su target D32/R32. |
| UIR (User Interface Resource) Editor | Attualmente le modifiche grafiche ai pannelli `.uir` richiedono l'apertura esterna nell'IDE CVI (`Open Panel in CVI`). | Dipendenza dall'IDE esterno per il layout visuale. | Connettere il workspace `UIRtools` (che ha già standardizzato le specifiche e il reverse engineering del formato binario `.uir`) all'estensione per fornire un inspector/editor Webview nativo. |
| Distribuzioni e Installer (`.cds`) | Manca ancora la gestione delle specifiche di installazione di LabWindows/CVI per pacchetti `.msi` o NI Package Manager (`.nipkg`). | Mancanza di packaging finale per ambienti di produzione. | Sviluppare il parser e compiler integration per i file di distribuzione `.cds`. |

### 4.2 Lista Ordinata dei Prossimi Step Consigliati

```mermaid
flowchart TD
    Step1["1. Sincronizzazione Worktree & Commit Main (v0.0.44)"] --> Step2["2. Modularizzazione di cviParser.ts"]
    Step2 --> Step3["3. Consolidamento DebugLauncher condiviso (Ninja / Compile.exe)"]
    Step3 --> Step4["4. Rifinitura Debug x86 (Toolchain GDB 32-bit integrata)"]
    Step4 --> Step5["5. Integrazione UIR Inspector (da UIRtools a Webview VS Code)"]
    Step5 --> Step6["6. Parser Distribuzioni CVI (.cds) e Installer Engine"]
```

1. **Step 1: Consolidamento del Repository Principale:**
   Effettuare il commit e la sincronizzazione di tutti i file modificati e non tracciati presenti nella cartella `D:\Megaris\_VScode\CVItools`, allineando i rami git alla versione 0.0.44.
2. **Step 2: Modularizzazione e Decomposizione di `cviParser.ts`:**
   Scindere il file monolitico estraendo la gestione delle sezioni INI, la manipolazione delle build actions e la conversione dei percorsi in file dedicati e coperti da test unitari.
3. **Step 3: Unificazione del Servizio di Lancio del Debugger (`CviDebugLauncherService`):**
   Rendere il debug nativo GDB completamente indipendente dall'engine di compilazione selezionato (Ninja o Compile.exe), evitando duplicazioni di codice nella configurazione dei breakpoint di trap e del tracciamento risorse.
4. **Step 4: Supporto Automatico GDB 32-bit per Target x86:**
   Estendere `cviPrerequisitesService.ts` affinché scarichi e configuri automaticamente `gdb32.exe` (MinGW32) quando il progetto attivo viene compilato in modalità `Debug` (x86).
5. **Step 5: Integrazione dell'Editor UIR (User Interface Resource):**
   Sfruttare le ricerche e gli strumenti sviluppati in `D:\Megaris\_VScode\UIRtools` per realizzare un visualizzatore/ispettore nativo per file `.uir` direttamente all'interno di un pannello Webview di VS Code.

### 4.3 Protocollo Operativo di Iterazione e Rilascio
Per garantire la tracciabilità e la disponibilità immediata delle modifiche per l'utente e per tutte le sessioni AI successive, vige la **regola tassativa**:
- Ogni singola iterazione che apporta modifiche al codice **deve generare un numero incrementale di versione/build** in `package.json` (es. 0.0.44 -> 0.0.45).
- Eseguire la compilazione (`npm run compile`) e i test (`npm test`).
- Generare il pacchetto VSIX (`build.cmd` o `npx vsce package --no-git-tag-version`).
- Installare il pacchetto in VS Code tramite `install.bat`.
- Effettuare un commit locale su Git con messaggio chiaro (**NO PUSH** sul remote).

---
*Fine documento `PROJECT_HANDOVER.md`*
