# PROJECT ROADBOOK: LabWindows/CVI Tools for Visual Studio Code
## Single Source of Truth: Architectural Reference, Technical Knowledge Base & Evolution Roadmap

> **Current Version:** `0.0.90` (December 2026)  
> **Publisher ID:** `drsurfer` | **Repository:** [vscode-labwindows-cvi-tools](https://github.com/drsurfer/vscode-labwindows-cvi-tools)  
> **Target:** Development, maintenance, and architectural evolution of the Visual Studio Code extension for National Instruments LabWindows™/CVI™ (ANSI C)  
> **Purpose of this Document:** Serve as a comprehensive, self-contained single source of truth describing current project state, internal architecture, critical Win32/GDB/Ninja/CVI engineering solutions, post-mortem lessons learned, and future evolution hypotheses. Designed to provide any engineer or LLM agent with full context to operate directly on the repository without requiring conversation history.

- **v0.0.61 – v0.0.71:** Automatic workspace sidebar/output reveal, lazy Debug Output channel, accurate incremental Ninja dependencies (`writeFileIfChanged`) and C/Pre/Post build step semantics, concise NI IDE-style Ninja output, `Compile File` (`Ctrl+F7`), GitHub Copilot Language Model Tools (`cvi_compile_file`, `cvi_build_project`, `cvi_get_toolchain_info`), VS Code Task Provider (`cvi`), standalone `cvi-build` CLI, `F11` step-into `--readnow`, simplified `<name>.code-workspace` & single-button Run/Debug sidebar UX, third-party license compliance (`THIRD_PARTY_NOTICES.md`, `licenses/`), and full CVI 2015 (`1500`/`1501`), CVI 2017 SP1 (`1701`), and CVI 2026 (`2600`) profile support alongside startup pack/discovery performance optimizations.
- **v0.0.72 – v0.0.77:** Workspace Trust gating & Restricted Mode (`limited`) support, untitled-workspace save prompt fixes, per-project isolated `.build.<project_name>` folders (with Windows `+H` hiding), native `.cws` `[Build Dependencies xxxx]` and drag-and-drop/keyboard project reordering, MSVC/Windows Kits removal from IntelliSense in favor of NI `SDKHeaderFiles` + `_CVI_`, `%CVITARGETNAME%` extension parity, and `-m32`/`-m64` Clang `compilerArgs` preventing `ms-vscode.cpptools` Output focus stealing.
- **v0.0.78 – v0.0.80:** Sidebar-driven **Target Settings** redesign (`Application`, `Runtime`, `Version & Signing` with **Preview substitutions** & **Macro Reference…**, `Build steps`, `Run & Debug`, `Dependencies`, `Misc`), bottom sticky **Save Now** with per-config diff isolation, Batch Build custom config support with name/bitness/Debug-Release dependency matching + fallback, and Ninja `resources.in.rc` / `manifest.xml` / `-console` / `-timestamp` / `instrsup*.lib` parity.
- **v0.0.81 – v0.0.85:** Responsive narrow-viewport top tab strip and `32×32` icon preview alignment; pure-Node PE `VS_FIXEDFILEINFO` 4-part `%cvi_ver` reader (`peVersionReader.ts`); disposable `compile.exe` `%company` probe cached in `globalState` (`cviCompanyProbe.ts`); complete single-pass CVI date/time format specifiers (`%H`, `%I`, `%M`, `%S`, `%nf`, `%p`, `%b`/`%B`, `%m`, `%d`, `%j`, `%a`/`%A`, `%w`, `%U`/`%W`, `%Y`/`%y`, `%x`/`%X`/`%c` with Windows regional formats via `win32Utils.ts`, `%z`/`%Z`, `%%`, `#` modifier); native `.prj` `Increment Version Numbers` 8-bit mask with Release auto-increment rebuild/bump; Target Settings divergence highlighting in *All Configurations*; OutputChannel auto-scroll wrapper (`outputAutoScroll.ts`); and removal of the false-positive `[Command Line Args xxxx]` `.cws` compatibility warning.
- **v0.0.89:** Externalized embedded HTML, CSS, and client-side JavaScript from all 9 extension webviews (`buildSettingsPanel.ts`, `buildOptionsPanel.ts`, `homePanel.ts`, `cviCpuStripchartPanel.ts`, `cviColorValueService.ts`, and `cviContextToolsService.ts`) into `media/webviews/<panel>/{index.html,styles.css,client.js}` loaded via `webview.asWebviewUri()` (`webviewUtils.ts`), enforced strict `script-src 'nonce-...'` CSP with `addEventListener`/event delegation instead of inline `on*` handlers, and added `webviewAssets.test.ts`.
- **v0.0.90:** Replaced the nested `silent` + `tb *ReportUPError+247` + `return` GDB trap with dynamic Python breakpoints (`cvi_install_runtime_traps` in `data/scripts/cvi_gdb_hooks.py`) resolving CVI's central runtime-error dispatcher and `ReportRuntimeError` across 32-bit and 64-bit `cvirte.dll`/`instrsup.dll`; fixed `cppdbg` pause loss, `FATAL` (`severity=3`) classification, static-library string/check popup bypasses, split DAP output buffering, raw `SIGSEGV` highlighting (`CviResourceTrackerService`), and `0x0000...` interrupt regex false positives (`CviDebugSessionStateService`, `CviThreadTrackerService`).

---

## 1. Project Identity & Architecture Overview

### 1.1 Executive Summary
`labwindows-cvi-tools` is a production-grade development environment for Visual Studio Code tailored for ANSI C applications built with **National Instruments LabWindows™/CVI™** (versions 2013 through 2020+). It overcomes the historical limitations of the proprietary NI CVI IDE by providing:
1. **High-Fidelity Workspace & Project Management:** Full roundtrip serialization of CVI workspace (`.cws`) and project (`.prj`) INI documents, virtual folder hierarchies, file inclusion/exclusion, and per-configuration target options.
2. **Dual-Engine Build Pipeline:**
   - **Discrete Ninja Engine:** Generates `build.ninja` and drives NI's native compiler toolchain directly (`clang.exe -cc1`, `rc.exe`, `cvilink.exe`) with multi-core parallelism (`-j <N>`), incremental dependency tracking (`deps = gcc`), Function Panel (`.fp`) recursive dependency resolution, 100% legacy-aligned compiler predefined macro synthesis (`cvi_defines`), and isolated intermediate artifact placement in `.build/<Config>/`.
   - **Legacy `compile.exe` Driver:** Concise build logging matching the NI IDE in the primary channel (`LabWindows/CVI`) with detailed diagnostics segregated into `LabWindows/CVI Build Trace`.
3. **Full Build Steps Lifecycle:** Strict execution order (Custom Build Actions $\rightarrow$ Pre-Build Actions $\rightarrow$ Post-Build Actions) with native expansion of all 17 CVI environment macros and atomic process cancellation via `taskkill /T /F`.
4. **Bundled Native Toolchain (Zero External Dependencies):** Native binaries bundled directly in `bin/toolchain/` (`ninja.exe` v1.13.2, `objcopy.exe` v2.47, `gdb.exe` v18.1 with Python 3.9 scripting support) resolving all debugging and compilation prerequisites with Priority 0 without requiring WinGet or MSYS2 packages.
5. **Advanced Native Debugging & Diagnostics (GDB / DWARF 4):**
   - In-memory PE DWARF symbol enabling via `objcopy.exe` and stoppoint FDE injection.
   - Non-intrusive live and exit resource tracking (memory allocations, UI panels, file handles) using Windows kernel `VirtualAlloc` to avoid CRT heap pollution, with segregated live vs. exit dump streams to eliminate false positive breakpoint leaks and structured call stack frame parsing.
   - Interception and visual decoration of CVI runtime errors (dynamically hooking CVI's central error dispatcher and `ReportRuntimeError` across 32-bit/64-bit `cvirte.dll` and `instrsup.dll`, plus `_UPLibBreakpoint`, `CVIAssert`, and raw hardware exceptions) cleanly pausing GDB before NI modal dialogs open and highlighting the offending user source frame.
   - Real-time kernel telemetry via `bin/cvi_telemetry.exe` (<0.1% CPU overhead) for thread monitoring and CPU stripchart analysis.
   - Streamlined *Run and Debug* sidebar with single dynamic Debug button gated by active configuration (enabled in Debug, disabled in Release).

### 1.2 System Architecture Diagram

```
┌─────────────────────────────────────────────────────────────────────────────┐
│ Visual Studio Code Client Host (TypeScript / Extension API)                 │
│                                                                             │
│  [Activity Bar & Sidebars]                                                  │
│   ├── CVI Workspace Explorer (cviTreeProvider.ts)                           │
│   │    └── Bitness Annotation .lib (32/64 bit via COFF Header Inspection)   │
│   ├── CVI Actions (quickActionsView.ts: Build & Run Hierarchy)              │
│   ├── Outline & Symbols (cviFileSymbolsProvider.ts - PlatformIO style)      │
│   ├── Library Explorer (jcLibEmbedded.ts)                                   │
│   ├── Resource Tracking View (cviResourceTreeProvider.ts)                   │
│   └── Process Threads [Experimental] (cviThreadTreeProvider.ts)             │
│                                                                             │
│  [Webview Configuration Panels]                                             │
│   ├── Build Options Panel (buildOptionsPanel.ts)                            │
│   ├── Target Settings Panel (buildSettingsPanel.ts)                         │
│   └── CPU Stripchart & Thread Telemetry (cviCpuStripchartPanel.ts)          │
│                                                                             │
│  [Editor & Core Services]                                                   │
│   ├── Encoding & Sanitizer (cviEncodingService.ts - Windows-1252/ANSI)      │
│   ├── Project Model & Modular Facade (cviParser.ts)                         │
│   ├── IntelliSense Bridge (cviCppToolsService.ts)                           │
│   ├── Configs Manager (cviConfigurationService.ts)                          │
│   ├── Prerequisites & CVI Doctor (cviPrerequisitesService.ts)               │
│   └── Macro Expansion & Environment (cviMacroService.ts - 17 CVI Macros)    │
└──────────────┬───────────────────────────────┬──────────────────────────────┘
               │                               │
               ▼                               ▼
┌──────────────────────────────────────────────┐ ┌────────────────────────────┐
│ Build Subsystem (Dual Engine Architecture)   │ │ Debug & Telemetry Engine   │
│                                              │ │                            │
│ 1. Discrete Ninja Engine                     │ │ • Debug Launcher Service   │
│    (cviNinjaGenerator.ts,                    │ │   (cviDebugLauncherService)│
│     cviDiscreteBuildService.ts)              │ │ • Static GDB Python Hooks  │
│    - Drives: clang.exe -cc1, rc.exe, cvilink │ │   (data/scripts/cvi_gdb_...)│
│    - Incremental deps (deps = gcc)           │ │ • DAP Interceptor (cppdbg) │
│    - Multi-core parallelism (-j <N>)         │ │ • PE DWARF Symbol Injector │
│    - .build/ intermediate isolation          │ │   (cviGdbDebugService.ts)  │
│    - Function Panel (.fp) recursive resolver │ │ • Resource Leak Engine     │
│ 2. Legacy Compile.exe Driver                 │ │   (cviResourceTracker...)  │
│    (cviBuildService.ts,                      │ │ • Kernel Telemetry Helper  │
│     cviBuildDiagnostics.ts)                  │ │   (bin/cvi_telemetry.exe)  │
│ 3. Build Steps Lifecycle Engine              │ │ • Debug Output Router      │
│    (cviBuildStepService.ts)                  │ │   (cviDebugOutputService)  │
│    - Custom, Pre-Build, Post-Build runner    │ └─────────────┬──────────────┘
│    - BuildStep.bat execution & drain logic   │               │
└──────────────────────┬───────────────────────┘               │
                       │                                       │
                       ▼                                       ▼
┌─────────────────────────────────────────────────────────────────────────────┐
│ Windows OS & Native Toolchain Boundary                                      │
│  - Bundled Toolchain: bin/toolchain/ (ninja.exe, gdb.exe, objcopy.exe)      │
│  - NI Toolchain: clang.exe -cc1, cvilink.exe, rc.exe, compile.exe, cvirte   │
│  - Windows NT Kernel: NtQuerySystemInformation, VirtualAlloc, Win32 Threads │
└─────────────────────────────────────────────────────────────────────────────┘
```

- **v0.0.61 – v0.0.71:** Automatic workspace sidebar/output reveal, lazy Debug Output channel, accurate incremental Ninja dependencies (`writeFileIfChanged`) and C/Pre/Post build step semantics, concise NI IDE-style Ninja output, `Compile File` (`Ctrl+F7`), GitHub Copilot Language Model Tools (`cvi_compile_file`, `cvi_build_project`, `cvi_get_toolchain_info`), VS Code Task Provider (`cvi`), standalone `cvi-build` CLI, `F11` step-into `--readnow`, simplified `<name>.code-workspace` & single-button Run/Debug sidebar UX, third-party license compliance (`THIRD_PARTY_NOTICES.md`, `licenses/`), and full CVI 2015 (`1500`/`1501`), CVI 2017 SP1 (`1701`), and CVI 2026 (`2600`) profile support alongside startup pack/discovery performance optimizations.
- **v0.0.72 – v0.0.77:** Workspace Trust gating & Restricted Mode (`limited`) support, untitled-workspace save prompt fixes, per-project isolated `.build.<project_name>` folders (with Windows `+H` hiding), native `.cws` `[Build Dependencies xxxx]` and drag-and-drop/keyboard project reordering, MSVC/Windows Kits removal from IntelliSense in favor of NI `SDKHeaderFiles` + `_CVI_`, `%CVITARGETNAME%` extension parity, and `-m32`/`-m64` Clang `compilerArgs` preventing `ms-vscode.cpptools` Output focus stealing.
- **v0.0.78 – v0.0.80:** Sidebar-driven **Target Settings** redesign (`Application`, `Runtime`, `Version & Signing` with **Preview substitutions** & **Macro Reference…**, `Build steps`, `Run & Debug`, `Dependencies`, `Misc`), bottom sticky **Save Now** with per-config diff isolation, Batch Build custom config support with name/bitness/Debug-Release dependency matching + fallback, and Ninja `resources.in.rc` / `manifest.xml` / `-console` / `-timestamp` / `instrsup*.lib` parity.
- **v0.0.81 – v0.0.85:** Responsive narrow-viewport top tab strip and `32×32` icon preview alignment; pure-Node PE `VS_FIXEDFILEINFO` 4-part `%cvi_ver` reader (`peVersionReader.ts`); disposable `compile.exe` `%company` probe cached in `globalState` (`cviCompanyProbe.ts`); complete single-pass CVI date/time format specifiers (`%H`, `%I`, `%M`, `%S`, `%nf`, `%p`, `%b`/`%B`, `%m`, `%d`, `%j`, `%a`/`%A`, `%w`, `%U`/`%W`, `%Y`/`%y`, `%x`/`%X`/`%c` with Windows regional formats via `win32Utils.ts`, `%z`/`%Z`, `%%`, `#` modifier); native `.prj` `Increment Version Numbers` 8-bit mask with Release auto-increment rebuild/bump; Target Settings divergence highlighting in *All Configurations*; OutputChannel auto-scroll wrapper (`outputAutoScroll.ts`); and removal of the false-positive `[Command Line Args xxxx]` `.cws` compatibility warning.
- **v0.0.89:** Externalized embedded HTML, CSS, and client-side JavaScript from all 9 extension webviews (`buildSettingsPanel.ts`, `buildOptionsPanel.ts`, `homePanel.ts`, `cviCpuStripchartPanel.ts`, `cviColorValueService.ts`, and `cviContextToolsService.ts`) into `media/webviews/<panel>/{index.html,styles.css,client.js}` loaded via `webview.asWebviewUri()` (`webviewUtils.ts`), enforced strict `script-src 'nonce-...'` CSP with `addEventListener`/event delegation instead of inline `on*` handlers, and added `webviewAssets.test.ts`.
- **v0.0.90:** Replaced the nested `silent` + `tb *ReportUPError+247` + `return` GDB trap with dynamic Python breakpoints (`cvi_install_runtime_traps` in `data/scripts/cvi_gdb_hooks.py`) resolving CVI's central runtime-error dispatcher and `ReportRuntimeError` across 32-bit and 64-bit `cvirte.dll`/`instrsup.dll`; fixed `cppdbg` pause loss, `FATAL` (`severity=3`) classification, static-library string/check popup bypasses, split DAP output buffering, raw `SIGSEGV` highlighting (`CviResourceTrackerService`), and `0x0000...` interrupt regex false positives (`CviDebugSessionStateService`, `CviThreadTrackerService`).

---

## 2. Directory Structure & Modular Decomposition

Following the major architectural refactoring in version `0.0.51`, monolithic files have been decomposed into focused domain submodules:

```
CVItools/
├── bin/
│   ├── cvi_telemetry.exe          # Native Windows NT telemetry helper (<0.1% CPU)
│   └── toolchain/                 # Bundled native GNU/Ninja toolchain (Priority 0)
│       ├── gdb.exe                # GDB 18.1 multiarch with embedded Python 3.9
│       ├── objcopy.exe            # GNU Binutils 2.47 for PE/DWARF symbol conversion
│       ├── ninja.exe              # Ninja 1.13.2 build engine
│       ├── *.dll                  # MinGW UCRT and Python support runtime libraries
│       └── share/gdb/             # GDB standard data directory and Python helpers
├── data/
│   ├── cvi_pack.json              # Standard CVI library definitions and symbols
│   ├── scripts/
│   │   └── cvi_gdb_hooks.py       # Static GDB Python hooks (tracking, printf, dump)
│   └── templates/                 # UIR template files
├── media/                         # Branding SVGs, dark/light icons, and externalized webview assets (`webviews/*`)
├── src/
│   ├── extension.ts               # Extension entry point, command wiring, doctor setup
│   ├── model/                     # Project representation and INI serialization
│   │   ├── cviIniUtils.ts         # Low-level INI chunking, backup rotation, path conversion
│   │   ├── cviTargetSettings.ts   # Target settings, version info, signing models & parsing
│   │   ├── cviBuildOptionsModel.ts# Compiler options, custom configs model & persistence
│   │   ├── cviLibrarySync.ts      # Deterministic .lib toggling and bitness conversion
│   │   ├── cviFolderManager.ts    # Virtual folder and file hierarchy mutations
│   │   ├── cviParser.ts           # Clean orchestrator facade re-exporting submodules
│   │   ├── iniDocument.ts         # High-fidelity INI document model preserving key order
│   │   ├── types.ts               # Core domain interfaces (workspace, project, file, mode)
│   │   └── cviWarningCatalog.ts   # Catalog of 139 Clang 3.3 compiler warnings
│   ├── native/
│   │   └── cvi_telemetry.c        # C source for Windows NT system process information
│   ├── providers/
│   │   ├── cviTreeProvider.ts     # Workspace explorer tree with COFF bitness inspection
│   │   ├── cviFileSymbolsProvider.ts # C file Outline provider (PlatformIO style)
│   │   ├── cviResourceTreeProvider.ts # Debugger resource tracking view
│   │   └── cviThreadTreeProvider.ts   # Debugger thread status tree view
│   ├── services/
│   │   ├── cviBuildDiagnostics.ts # Diagnostic parsing, location hints, concise formatting
│   │   ├── cviDebugLauncherService.ts # Debug configuration builder and GDB trap generator
│   │   ├── cviBuildService.ts     # Legacy compile.exe coordinator and batch build runner
│   │   ├── cviDiscreteBuildService.ts # Ninja discrete build orchestrator
│   │   ├── cviNinjaGenerator.ts   # Generates build.ninja and compiler response files
│   │   ├── cviBuildStepService.ts # Batch execution runner for pre/custom/post build steps
│   │   ├── cviMacroService.ts     # Resolves all 17 CVI environment variables
│   │   ├── cviGdbDebugService.ts  # Toolchain discovery, PE DWARF converter, main ret locator
│   │   ├── cviResourceTrackerService.ts # Live heap/control snapshot analyzer
│   │   ├── cviThreadTrackerService.ts # Telemetry process driver and DAP call stack syncer
│   │   ├── cviDebugOutputService.ts # Dedicated debug console output parser
│   │   ├── cviWorkspaceService.ts # Active workspace state and project switching
│   │   ├── cviProjectSettingsService.ts # Workspace run settings persistence
│   │   ├── cviPrerequisitesService.ts   # Diagnostics doctor and cpptools profile sync
│   │   └── cviCppToolsService.ts  # c_cpp_properties.json synchronization
│   ├── utils/
│   │   ├── cleanUtils.ts          # Extended clean matching cvi-clean.json patterns
│   │   ├── encodingUtils.ts       # Windows-1252 / UTF-8 text transcoding
│   │   ├── pathUtils.ts           # Windows-to-CVI path formatting and long value splitting
│   │   ├── textUtils.ts           # Output stream normalization
│   │   ├── webviewUtils.ts        # Shared webview template loader, nonce generator, and asWebviewUri helpers
│   │   └── win32Utils.ts          # Windows binary execution and WinGet helpers
│   └── views/
│       ├── buildOptionsPanel.ts   # Webview for compiler warnings and build settings
│       ├── buildSettingsPanel.ts  # Webview for target executable settings and version info
│       ├── cviCpuStripchartPanel.ts # Real-time CPU usage stripchart and thread table
│       ├── homePanel.ts           # Overview and quick-action hub
│       └── quickActionsView.ts    # Tree view for Build and Run hierarchical actions
└── test/
    ├── unit/                      # Node.js built-in test runner unit test suites (71 tests)
    └── e2e/                       # End-to-end integration tests
```

- **v0.0.61 – v0.0.71:** Automatic workspace sidebar/output reveal, lazy Debug Output channel, accurate incremental Ninja dependencies (`writeFileIfChanged`) and C/Pre/Post build step semantics, concise NI IDE-style Ninja output, `Compile File` (`Ctrl+F7`), GitHub Copilot Language Model Tools (`cvi_compile_file`, `cvi_build_project`, `cvi_get_toolchain_info`), VS Code Task Provider (`cvi`), standalone `cvi-build` CLI, `F11` step-into `--readnow`, simplified `<name>.code-workspace` & single-button Run/Debug sidebar UX, third-party license compliance (`THIRD_PARTY_NOTICES.md`, `licenses/`), and full CVI 2015 (`1500`/`1501`), CVI 2017 SP1 (`1701`), and CVI 2026 (`2600`) profile support alongside startup pack/discovery performance optimizations.
- **v0.0.72 – v0.0.77:** Workspace Trust gating & Restricted Mode (`limited`) support, untitled-workspace save prompt fixes, per-project isolated `.build.<project_name>` folders (with Windows `+H` hiding), native `.cws` `[Build Dependencies xxxx]` and drag-and-drop/keyboard project reordering, MSVC/Windows Kits removal from IntelliSense in favor of NI `SDKHeaderFiles` + `_CVI_`, `%CVITARGETNAME%` extension parity, and `-m32`/`-m64` Clang `compilerArgs` preventing `ms-vscode.cpptools` Output focus stealing.
- **v0.0.78 – v0.0.80:** Sidebar-driven **Target Settings** redesign (`Application`, `Runtime`, `Version & Signing` with **Preview substitutions** & **Macro Reference…**, `Build steps`, `Run & Debug`, `Dependencies`, `Misc`), bottom sticky **Save Now** with per-config diff isolation, Batch Build custom config support with name/bitness/Debug-Release dependency matching + fallback, and Ninja `resources.in.rc` / `manifest.xml` / `-console` / `-timestamp` / `instrsup*.lib` parity.
- **v0.0.81 – v0.0.85:** Responsive narrow-viewport top tab strip and `32×32` icon preview alignment; pure-Node PE `VS_FIXEDFILEINFO` 4-part `%cvi_ver` reader (`peVersionReader.ts`); disposable `compile.exe` `%company` probe cached in `globalState` (`cviCompanyProbe.ts`); complete single-pass CVI date/time format specifiers (`%H`, `%I`, `%M`, `%S`, `%nf`, `%p`, `%b`/`%B`, `%m`, `%d`, `%j`, `%a`/`%A`, `%w`, `%U`/`%W`, `%Y`/`%y`, `%x`/`%X`/`%c` with Windows regional formats via `win32Utils.ts`, `%z`/`%Z`, `%%`, `#` modifier); native `.prj` `Increment Version Numbers` 8-bit mask with Release auto-increment rebuild/bump; Target Settings divergence highlighting in *All Configurations*; OutputChannel auto-scroll wrapper (`outputAutoScroll.ts`); and removal of the false-positive `[Command Line Args xxxx]` `.cws` compatibility warning.
- **v0.0.89:** Externalized embedded HTML, CSS, and client-side JavaScript from all 9 extension webviews (`buildSettingsPanel.ts`, `buildOptionsPanel.ts`, `homePanel.ts`, `cviCpuStripchartPanel.ts`, `cviColorValueService.ts`, and `cviContextToolsService.ts`) into `media/webviews/<panel>/{index.html,styles.css,client.js}` loaded via `webview.asWebviewUri()` (`webviewUtils.ts`), enforced strict `script-src 'nonce-...'` CSP with `addEventListener`/event delegation instead of inline `on*` handlers, and added `webviewAssets.test.ts`.
- **v0.0.90:** Replaced the nested `silent` + `tb *ReportUPError+247` + `return` GDB trap with dynamic Python breakpoints (`cvi_install_runtime_traps` in `data/scripts/cvi_gdb_hooks.py`) resolving CVI's central runtime-error dispatcher and `ReportRuntimeError` across 32-bit and 64-bit `cvirte.dll`/`instrsup.dll`; fixed `cppdbg` pause loss, `FATAL` (`severity=3`) classification, static-library string/check popup bypasses, split DAP output buffering, raw `SIGSEGV` highlighting (`CviResourceTrackerService`), and `0x0000...` interrupt regex false positives (`CviDebugSessionStateService`, `CviThreadTrackerService`).

---

## 3. Key Design Decisions & Core Subsystems

### 3.1 Discrete Ninja Build vs. Legacy Compile.exe
Historically (v0.0.1–v0.0.23), compilation was executed exclusively via `compile.exe`. This had severe limitations: single-threaded execution, opaque temporary batch files, file locking conflicts, and lack of dependency awareness.
- **Ninja Engine (`cviNinjaGenerator.ts`, `cviDiscreteBuildService.ts`):** Directly invokes NI's internal binaries:
  - `clang.exe -cc1` (NI CVI Clang 3.3 ANSI C compiler)
  - `rc.exe` (Windows Resource Compiler for UAC manifests, icons, and version info)
  - `cvilink.exe` (NI incremental linker)
- Incremental header tracking is achieved via `-dependency-file` and `-MT` (`deps = gcc`). Recompilations of unchanged files complete in milliseconds.
- Intermediate object files are isolated in `.build/<Config>/` (e.g., `.build/Debug64/`), keeping source directories clean.
- Both engines remain fully supported: users can toggle between Ninja and Compile.exe at any time in *Build Options*.

### 3.2 Deterministic Static Library Management (`.lib`)
LabWindows/CVI projects heavily rely on static libraries that differ between Debug and Release or between 32-bit and 64-bit architectures:
1. **Auto Debug/Release Switching:** In Debug modes, libraries matching `*_debug.lib` are automatically enabled (`Exclude = False`) while release variants are excluded (`Exclude = True`). In Release modes, this rule is inverted.
2. **Automatic Bitness Path Rewriting:** Switching between 32-bit and 64-bit targets dynamically rewrites library paths containing `/msvc/` or `\msvc\` to `/msvc64/` and vice versa.
3. **COFF Header Binary Inspection:** The workspace tree inspects the binary COFF header of every `.lib` file (`!<arch>\n` archive header, machine types `0x8664` for x64, `0x014c` for x86) to display exact `(32 bit)` or `(64 bit)` annotations.
4. **Flushed Atomic Copying:** Library placement is guarded by `ensureLibraryFlushedAndValid` using `cmd.exe /d /c copy /y /b` followed by explicit `fsyncSync` and header verification to prevent 0-byte corrupted library locks from antivirus scanners.

### 3.3 Function Panel (`.fp`) Recursive Dependency Resolution
Instrument drivers in LabWindows/CVI encapsulate function panel definitions in binary `.fp` files. In Ninja builds, `cviNinjaGenerator.ts` recursively traverses `.fp` files:
- Inspects referenced auxiliary panels (e.g. `toolbox.fp`, `inifile.fp`).
- Automatically resolves required `.c` sources, `.h` headers, and precompiled `.obj`/`.lib` artifacts from the active NI CVI installation SDK directories.
- Completely prevents `unresolved external symbol` linker errors without requiring manual library additions.

### 3.4 Build Steps Lifecycle & 17 CVI Environment Macros
CVI defines strict temporal semantics for build actions:
- **Custom Build Actions:** Executed before compiling any file.
- **Pre-Build Actions:** Executed after dependency verification only if compilation is needed (or during full rebuild).
- **Post-Build Actions:** Executed strictly if the compilation and linking succeeded (`exitCode === 0`).

`cviBuildStepService.ts` generates dedicated batch files (`BuildStep.bat`) that set the working directory to `%CVIPROJDIR%` and inject all 17 CVI process environment variables:
`%CVIDIR%`, `%CVIPROJDIR%`, `%CVIPROJNAME%`, `%CVIPROJPATH%`, `%CVITARGETDIR%`, `%CVITARGETNAME%`, `%CVITARGETPATH%`, `%CVIBUILDCONFIG%`, `%CVIBUILDENGINE%`, `%CVIVXIPNPDIR%`, `%CVIIVIDIR%`, `%CVIWINDIR%`, `%CVISYSDIR%`, `%CVIPUBDOCSDIR%`, `%CVISHAREDDIR%`, `%CVITARGETFILEVER%`, `%CVITARGETPRODVER%`.
Variable expansion is delegated natively to `cmd.exe`, preventing regex replacement corruption.

- **v0.0.61 – v0.0.71:** Automatic workspace sidebar/output reveal, lazy Debug Output channel, accurate incremental Ninja dependencies (`writeFileIfChanged`) and C/Pre/Post build step semantics, concise NI IDE-style Ninja output, `Compile File` (`Ctrl+F7`), GitHub Copilot Language Model Tools (`cvi_compile_file`, `cvi_build_project`, `cvi_get_toolchain_info`), VS Code Task Provider (`cvi`), standalone `cvi-build` CLI, `F11` step-into `--readnow`, simplified `<name>.code-workspace` & single-button Run/Debug sidebar UX, third-party license compliance (`THIRD_PARTY_NOTICES.md`, `licenses/`), and full CVI 2015 (`1500`/`1501`), CVI 2017 SP1 (`1701`), and CVI 2026 (`2600`) profile support alongside startup pack/discovery performance optimizations.
- **v0.0.72 – v0.0.77:** Workspace Trust gating & Restricted Mode (`limited`) support, untitled-workspace save prompt fixes, per-project isolated `.build.<project_name>` folders (with Windows `+H` hiding), native `.cws` `[Build Dependencies xxxx]` and drag-and-drop/keyboard project reordering, MSVC/Windows Kits removal from IntelliSense in favor of NI `SDKHeaderFiles` + `_CVI_`, `%CVITARGETNAME%` extension parity, and `-m32`/`-m64` Clang `compilerArgs` preventing `ms-vscode.cpptools` Output focus stealing.
- **v0.0.78 – v0.0.80:** Sidebar-driven **Target Settings** redesign (`Application`, `Runtime`, `Version & Signing` with **Preview substitutions** & **Macro Reference…**, `Build steps`, `Run & Debug`, `Dependencies`, `Misc`), bottom sticky **Save Now** with per-config diff isolation, Batch Build custom config support with name/bitness/Debug-Release dependency matching + fallback, and Ninja `resources.in.rc` / `manifest.xml` / `-console` / `-timestamp` / `instrsup*.lib` parity.
- **v0.0.81 – v0.0.85:** Responsive narrow-viewport top tab strip and `32×32` icon preview alignment; pure-Node PE `VS_FIXEDFILEINFO` 4-part `%cvi_ver` reader (`peVersionReader.ts`); disposable `compile.exe` `%company` probe cached in `globalState` (`cviCompanyProbe.ts`); complete single-pass CVI date/time format specifiers (`%H`, `%I`, `%M`, `%S`, `%nf`, `%p`, `%b`/`%B`, `%m`, `%d`, `%j`, `%a`/`%A`, `%w`, `%U`/`%W`, `%Y`/`%y`, `%x`/`%X`/`%c` with Windows regional formats via `win32Utils.ts`, `%z`/`%Z`, `%%`, `#` modifier); native `.prj` `Increment Version Numbers` 8-bit mask with Release auto-increment rebuild/bump; Target Settings divergence highlighting in *All Configurations*; OutputChannel auto-scroll wrapper (`outputAutoScroll.ts`); and removal of the false-positive `[Command Line Args xxxx]` `.cws` compatibility warning.
- **v0.0.89:** Externalized embedded HTML, CSS, and client-side JavaScript from all 9 extension webviews (`buildSettingsPanel.ts`, `buildOptionsPanel.ts`, `homePanel.ts`, `cviCpuStripchartPanel.ts`, `cviColorValueService.ts`, and `cviContextToolsService.ts`) into `media/webviews/<panel>/{index.html,styles.css,client.js}` loaded via `webview.asWebviewUri()` (`webviewUtils.ts`), enforced strict `script-src 'nonce-...'` CSP with `addEventListener`/event delegation instead of inline `on*` handlers, and added `webviewAssets.test.ts`.
- **v0.0.90:** Replaced the nested `silent` + `tb *ReportUPError+247` + `return` GDB trap with dynamic Python breakpoints (`cvi_install_runtime_traps` in `data/scripts/cvi_gdb_hooks.py`) resolving CVI's central runtime-error dispatcher and `ReportRuntimeError` across 32-bit and 64-bit `cvirte.dll`/`instrsup.dll`; fixed `cppdbg` pause loss, `FATAL` (`severity=3`) classification, static-library string/check popup bypasses, split DAP output buffering, raw `SIGSEGV` highlighting (`CviResourceTrackerService`), and `0x0000...` interrupt regex false positives (`CviDebugSessionStateService`, `CviThreadTrackerService`).

---

## 4. Critical Post-Mortem Engineering Lessons (Do Not Repeat)

### 4.1 The 65-Byte & 51-Byte Phantom Leaks (GDB Infcall Memory Corruption)
- **Problem:** On every single debugger step (`F10`) or breakpoint stop, the Resource Tracker showed an active allocation of 65 bytes (or 51 bytes) originating inside `cvirte.dll`, which persisted as a false-positive leak.
- **Root Cause:** When evaluating `__CVI_Resource_DumpToFile("path")`, GDB executed an inferior call (`infcall`). By default, passing string literals allocates memory on the target process heap via `malloc()`. Because CVI runtime tracking instruments `malloc()`, it tracked GDB's temporary buffer as an unfreed application allocation.
- **Solution:** 
  1. Allocate a persistent diagnostic buffer outside the CRT heap using the Windows NT kernel API:
     ```python
     res = gdb.parse_and_eval("(void*)VirtualAlloc(0, 512, 0x3000, 4)")
     ```
  2. Write the file path directly into this persistent virtual page via `inferior.write_memory()`.
  3. Implement structural filtering in `cviResourceModel.ts` rejecting non-user allocations matching path buffer envelopes.
- **RULE:** NEVER evaluate inline string literals inside GDB `call (...)` or `parse_and_eval` on a CVI-tracked process.

### 4.2 Multi-Threaded Inferior Call Heap Corruption (`0xc0000374`)
- **Problem:** Debugging multi-threaded CVI applications (`CmtScheduleThreadPoolFunction`) caused silent target process crashes after 3–4 breakpoint hits.
- **Root Cause:** Executing a synchronous inferior function call on one thread while another thread hit a breakpoint or resumed execution corrupted the CVI runtime internal data structures.
- **Solution:**
  1. Keep `labwindowsCvi.resourceTracking.autoRefreshOnBreakpoint` enabled (`true`) with a 400 ms deferred debounce (for instant 0 ms breakpoint highlight) and cancel pending queries on `continue`/`step`/`dispose`.
  2. Always enforce GDB **Scheduler Locking** during `_cvi_do_dump_resources` (`data/scripts/cvi_gdb_hooks.py`):
     ```gdb
     set scheduler-locking on
     # ... perform safe inspection ...
     set scheduler-locking <previous_mode>
     ```
- **RULE:** Never invoke inferior functions on multi-threaded targets without freezing the scheduler.

### 4.3 Modal Blocking Message Box on Debugger Continue
- **Problem:** When CVI runtime error checking detected a condition (e.g. uninitialized variable via `_LocalsRuntimeCheck`), GDB caught `ReportUPError`, but resuming with `F5` triggered Windows modal dialogs that blocked execution.
- **Root Cause:** Resuming execution inside `ReportUPError` allowed its assembly code to proceed to the Win32 `MessageBox` call.
- **Solution:** Force immediate stack frame popping via GDB `return`:
  ```gdb
  break ReportUPError
  commands
    silent
    printf "\n [LABWINDOWS/CVI RUN-TIME CHECK ERROR] Execution paused...\n"
    return
  end
  ```
- **RULE:** Always pop the stack frame on intercepted runtime error handlers to prevent modal UI display.

### 4.4 Red Exception Box "Hit Breakpoint N"
- **Problem:** VS Code displayed an unhandled exception notification: "Exception has occurred. Hit breakpoint 3" for internal GDB hooks.
- **Root Cause:** MIEngine treats breakpoint IDs not created via the VS Code DAP UI as unhandled exceptions unless explicitly instructed.
- **Solution:** Add `"unknownBreakpointHandling": "stop"` to the `launch.json` configuration.

### 4.5 Static GDB Python Scripts vs. Embedded Multiline Strings
- **Problem:** Embedding 110+ lines of Python hooks directly inside `.gdb` script strings caused escaping issues (`\\` vs `\`), syntax parsing bugs, and bloated temporary script generation.
- **Solution:** Dedicated static script `data/scripts/cvi_gdb_hooks.py`. The generated GDB trap script simply sources the file:
  ```gdb
  source <path>/data/scripts/cvi_gdb_hooks.py
  ```
  GDB natively recognizes `.py` file extensions and evaluates them directly with its internal Python engine.

- **v0.0.61 – v0.0.71:** Automatic workspace sidebar/output reveal, lazy Debug Output channel, accurate incremental Ninja dependencies (`writeFileIfChanged`) and C/Pre/Post build step semantics, concise NI IDE-style Ninja output, `Compile File` (`Ctrl+F7`), GitHub Copilot Language Model Tools (`cvi_compile_file`, `cvi_build_project`, `cvi_get_toolchain_info`), VS Code Task Provider (`cvi`), standalone `cvi-build` CLI, `F11` step-into `--readnow`, simplified `<name>.code-workspace` & single-button Run/Debug sidebar UX, third-party license compliance (`THIRD_PARTY_NOTICES.md`, `licenses/`), and full CVI 2015 (`1500`/`1501`), CVI 2017 SP1 (`1701`), and CVI 2026 (`2600`) profile support alongside startup pack/discovery performance optimizations.
- **v0.0.72 – v0.0.77:** Workspace Trust gating & Restricted Mode (`limited`) support, untitled-workspace save prompt fixes, per-project isolated `.build.<project_name>` folders (with Windows `+H` hiding), native `.cws` `[Build Dependencies xxxx]` and drag-and-drop/keyboard project reordering, MSVC/Windows Kits removal from IntelliSense in favor of NI `SDKHeaderFiles` + `_CVI_`, `%CVITARGETNAME%` extension parity, and `-m32`/`-m64` Clang `compilerArgs` preventing `ms-vscode.cpptools` Output focus stealing.
- **v0.0.78 – v0.0.80:** Sidebar-driven **Target Settings** redesign (`Application`, `Runtime`, `Version & Signing` with **Preview substitutions** & **Macro Reference…**, `Build steps`, `Run & Debug`, `Dependencies`, `Misc`), bottom sticky **Save Now** with per-config diff isolation, Batch Build custom config support with name/bitness/Debug-Release dependency matching + fallback, and Ninja `resources.in.rc` / `manifest.xml` / `-console` / `-timestamp` / `instrsup*.lib` parity.
- **v0.0.81 – v0.0.85:** Responsive narrow-viewport top tab strip and `32×32` icon preview alignment; pure-Node PE `VS_FIXEDFILEINFO` 4-part `%cvi_ver` reader (`peVersionReader.ts`); disposable `compile.exe` `%company` probe cached in `globalState` (`cviCompanyProbe.ts`); complete single-pass CVI date/time format specifiers (`%H`, `%I`, `%M`, `%S`, `%nf`, `%p`, `%b`/`%B`, `%m`, `%d`, `%j`, `%a`/`%A`, `%w`, `%U`/`%W`, `%Y`/`%y`, `%x`/`%X`/`%c` with Windows regional formats via `win32Utils.ts`, `%z`/`%Z`, `%%`, `#` modifier); native `.prj` `Increment Version Numbers` 8-bit mask with Release auto-increment rebuild/bump; Target Settings divergence highlighting in *All Configurations*; OutputChannel auto-scroll wrapper (`outputAutoScroll.ts`); and removal of the false-positive `[Command Line Args xxxx]` `.cws` compatibility warning.
- **v0.0.89:** Externalized embedded HTML, CSS, and client-side JavaScript from all 9 extension webviews (`buildSettingsPanel.ts`, `buildOptionsPanel.ts`, `homePanel.ts`, `cviCpuStripchartPanel.ts`, `cviColorValueService.ts`, and `cviContextToolsService.ts`) into `media/webviews/<panel>/{index.html,styles.css,client.js}` loaded via `webview.asWebviewUri()` (`webviewUtils.ts`), enforced strict `script-src 'nonce-...'` CSP with `addEventListener`/event delegation instead of inline `on*` handlers, and added `webviewAssets.test.ts`.
- **v0.0.90:** Replaced the nested `silent` + `tb *ReportUPError+247` + `return` GDB trap with dynamic Python breakpoints (`cvi_install_runtime_traps` in `data/scripts/cvi_gdb_hooks.py`) resolving CVI's central runtime-error dispatcher and `ReportRuntimeError` across 32-bit and 64-bit `cvirte.dll`/`instrsup.dll`; fixed `cppdbg` pause loss, `FATAL` (`severity=3`) classification, static-library string/check popup bypasses, split DAP output buffering, raw `SIGSEGV` highlighting (`CviResourceTrackerService`), and `0x0000...` interrupt regex false positives (`CviDebugSessionStateService`, `CviThreadTrackerService`).

---

## 5. Version History & Milestone Log

- **v0.0.0 – v0.0.6:** Baseline standalone repository, transition from legacy DDE/ActiveX to native DAP/GDB debugging, initial CVI Resource Tracking, VirtualAlloc buffer allocation eliminating 65-byte phantom leak.
- **v0.0.7 – v0.0.13:** Runtime error interception (`ReportUPError`) with inline editor decorations and modal dialog suppression. Modern PlatformIO-style C file Outline with Follow Cursor, Category Sorting, and interactive Filter-on-Type.
- **v0.0.14 – v0.0.23:** Custom build configuration engine, multi-project workspace dependency inheritance, native C telemetry helper (`cvi_telemetry.exe`, <0.1% CPU), CPU stripchart panel, scheduler-locking heap corruption fix.
- **v0.0.24 – v0.0.36:** Dedicated `LabWindows/CVI Debug Output` channel capturing `DebugPrintf` and `OutputDebugString`. Introduction of the Discrete Ninja Build engine (`clang.exe -cc1`, `rc.exe`, `cvilink.exe`) with multi-core parallelism. Hierarchical Build & Run Action Tree.
- **v0.0.37 – v0.0.44:** Full Build Steps lifecycle engine (Custom, Pre, Post) with 17 CVI environment macros. Function Panel (`.fp`) recursive dependency resolver. Deterministic static library management (`_debug.lib` auto-switch, `/msvc/` $\leftrightarrow$ `/msvc64/` conversion, and COFF header bitness inspection).
- **v0.0.45 – v0.0.49:** Bundled native toolchain in `bin/toolchain/` (Ninja 1.13.2, GDB 18.1, Binutils 2.47) with Priority 0 discovery. Dynamic dark theme contrast enhancements for disabled controls. Three-tier Debugging Level mapping (`None`, `Standard`, `Extended`). GDB Python command persistent allocation fix for 51-byte artifacts. DAP filtering of internal `_UP_@` runtime checking variables.
- **v0.0.50:** Dual-channel build logging refactoring. Legacy build output conciseness matching NI IDE format (`Build Status (<proj>, <cfg>)` + status) in primary channel; detailed diagnostics, environment context, and GDB/resource logs strictly routed to `LabWindows/CVI Build Trace`. Cleaned up Run and Debug sidebar to display a single dynamic Debug button gated by configuration.
- **v0.0.51:** Code efficiency refactoring and documentation consolidation:
  - Decomposed `cviBuildService.ts` by extracting `cviBuildDiagnostics.ts` and `cviDebugLauncherService.ts`.
  - Extracted inline GDB Python hooks into `data/scripts/cvi_gdb_hooks.py`.
  - Decomposed `cviParser.ts` into `cviIniUtils.ts`, `cviTargetSettings.ts`, `cviBuildOptionsModel.ts`, `cviLibrarySync.ts`, and `cviFolderManager.ts`, dropping file size from 2,817 to ~520 lines while maintaining 100% API compatibility.
  - Merged and consolidated project documentation into this `PROJECT_ROADBOOK.md`.
- **v0.0.52:** Resource tracking stale breakpoint false positives and call stack standardization:
  - Segregated live breakpoint dumps (`cvi_res_dump_live.txt`) from final process exit dumps (`cvi_res_dump_exit.txt`).
  - Added deterministic clearing on resume and silent exit breakpoints on `main` return addresses and CRT termination functions.
  - Standardized call stack format to `<function_name> at <file_path>:<line_number>` with multi-file project disambiguation and internal stub filtering.
- **v0.0.53:** Predefined macros alignment for Ninja compiler parity:
  - Audited autonomous Clang definitions vs. legacy batch-injected macros.
  - Dynamic synthesis of `_CVI_`, `_CVI_DEBUG_`/`NDEBUG`, target types (`_CVI_EXE_`, `_CVI_DLL_`, `_CVI_LIB_`), bitness, FDS/Base licensing, runtime support, SxS binding, profiling levels, and UTF-8 encoding.
- **v0.0.54:** Standard debugging leak suppression, dynamic `SetEnableResourceTracking(1)` activation, and status bar color fix:
  - Removed unconditional runtime promotion to level 3 in GDB hooks; inferior process adheres strictly to configured debugging level.
  - Silent GDB breakpoint on `SetEnableResourceTracking` emits real-time DAP event `[CVI_RESOURCE_TRACKING_STATE] <val>`.
  - Resource Tracking panel dynamically unlocks and displays live allocations upon `SetEnableResourceTracking(1)` in Standard mode, reporting exit leaks only when tracking was activated.
  - Removed `.vscode/settings.json` mutations in `extension.ts`, relying on native VS Code `statusBar.debuggingBackground` without reload flickers or permanent orange lock.
- **v0.0.55:** Startup prerequisites concise logging & orange debugging status bar (`#cc6633`) via `statusBar.debuggingBackground`.
- **v0.0.56:** Live breakpoint `Signal 0` auto-resume, zero-latency breakpoint handling for large multithreaded apps, and auto-Debug sidebar switch:
  - Created `CviDebugSessionStateService` (`cviDebugSessionState.ts`) to auto-resume Windows GDB `Signal 0` interrupts caused by live `setBreakpoints` while running and immediately focus `workbench.view.debug` on genuine breakpoints.
  - Gated `highlightErrorLineFromSession()` strictly on `hasPendingRuntimeError`, switched `autoRefreshOnBreakpoint` default to `false` (matching §4.2), added per-parse file caching in `cviResourceModel.ts`, and eliminated multi-thread `stackTrace` storms when Process Threads view is closed.
- **v0.0.57:** Multi-version LabWindows/CVI 2017/2020 support & fallback profile architecture:
  - Added `cviVersionProfile.ts` registry recognizing `2017` (`1700`) and `2020` (`2000`) with warn-once + 2020 baseline fallback for unrecognized versions.
  - Fixed CVI 2017 IntelliSense `compilerPath` by prioritizing `bin/clang/3.3/clang.exe` over legacy `clang-cc.exe` and `2.9/clang.exe`.
  - Passed explicit `-debuglevel=1|2|3` to `compile.exe` so Extended Resource Tracking succeeds when compiling via legacy driver.
  - Gated 2020-only Ninja/Clang/linker switches & `CVI_UTF8`, deduplicated `CC_options.txt` flags, emitted `-loadextmod`, added `ProgramData` lib/include resolution, aligned `"Real-time only"` (`_LINK_CVI_LVRT_`) and 64-bit macros, and preserved `.prj`/`.cws` format fidelity.
- **v0.0.58:** Always-on Resource Tracking auto-refresh (`default: true` + GDB `scheduler-locking on` in `_cvi_do_dump_resources`), removal of orphaned global `labwindowsCvi.numberOfConcurrentCompiles` setting in favor of per-project Build Options, and blocking all build/rebuild/clean/batch/file-compile actions while debugging (`guardBuildWhileDebugging`, `!inDebugMode` menu gating, live `QuickActionsView` lock state).
- **v0.0.59:** LabWindows/CVI 2019 support (`CVI_2019_PROFILE`: omits 2020 encoding/identifier flags while enabling `-cvi-no-builtin-functions` and `-project:`, searches both `<root>` and `ProgramData` `msvc[64]` libs, `_CVI_="1900"`) and UIR template consolidation (`blank-cvi2017-2019.uir` (`uI23`) + `blank-cvi2020.uir` (`uI24`), retiring `blank-cvi2012.uir`).
- **v0.0.60:** Transparent `.cws` $\leftrightarrow$ `.code-workspace` binding (auto-activation via `workspaceContains`, `extensions.recommendations`, multi-project roots, no untitled workspace save prompts on close) and `F11` Step-Into fix for function pointers and user functions via $O(F \log L)$ DWARF `.debug_line` prologue coverage patching (`dwarfLinePatcher.ts`) + fast-path `objcopy` caching.

- **v0.0.61 – v0.0.71:** Automatic workspace sidebar/output reveal, lazy Debug Output channel, accurate incremental Ninja dependencies (`writeFileIfChanged`) and C/Pre/Post build step semantics, concise NI IDE-style Ninja output, `Compile File` (`Ctrl+F7`), GitHub Copilot Language Model Tools (`cvi_compile_file`, `cvi_build_project`, `cvi_get_toolchain_info`), VS Code Task Provider (`cvi`), standalone `cvi-build` CLI, `F11` step-into `--readnow`, simplified `<name>.code-workspace` & single-button Run/Debug sidebar UX, third-party license compliance (`THIRD_PARTY_NOTICES.md`, `licenses/`), and full CVI 2015 (`1500`/`1501`), CVI 2017 SP1 (`1701`), and CVI 2026 (`2600`) profile support alongside startup pack/discovery performance optimizations.
- **v0.0.72 – v0.0.77:** Workspace Trust gating & Restricted Mode (`limited`) support, untitled-workspace save prompt fixes, per-project isolated `.build.<project_name>` folders (with Windows `+H` hiding), native `.cws` `[Build Dependencies xxxx]` and drag-and-drop/keyboard project reordering, MSVC/Windows Kits removal from IntelliSense in favor of NI `SDKHeaderFiles` + `_CVI_`, `%CVITARGETNAME%` extension parity, and `-m32`/`-m64` Clang `compilerArgs` preventing `ms-vscode.cpptools` Output focus stealing.
- **v0.0.78 – v0.0.80:** Sidebar-driven **Target Settings** redesign (`Application`, `Runtime`, `Version & Signing` with **Preview substitutions** & **Macro Reference…**, `Build steps`, `Run & Debug`, `Dependencies`, `Misc`), bottom sticky **Save Now** with per-config diff isolation, Batch Build custom config support with name/bitness/Debug-Release dependency matching + fallback, and Ninja `resources.in.rc` / `manifest.xml` / `-console` / `-timestamp` / `instrsup*.lib` parity.
- **v0.0.81 – v0.0.85:** Responsive narrow-viewport top tab strip and `32×32` icon preview alignment; pure-Node PE `VS_FIXEDFILEINFO` 4-part `%cvi_ver` reader (`peVersionReader.ts`); disposable `compile.exe` `%company` probe cached in `globalState` (`cviCompanyProbe.ts`); complete single-pass CVI date/time format specifiers (`%H`, `%I`, `%M`, `%S`, `%nf`, `%p`, `%b`/`%B`, `%m`, `%d`, `%j`, `%a`/`%A`, `%w`, `%U`/`%W`, `%Y`/`%y`, `%x`/`%X`/`%c` with Windows regional formats via `win32Utils.ts`, `%z`/`%Z`, `%%`, `#` modifier); native `.prj` `Increment Version Numbers` 8-bit mask with Release auto-increment rebuild/bump; Target Settings divergence highlighting in *All Configurations*; OutputChannel auto-scroll wrapper (`outputAutoScroll.ts`); and removal of the false-positive `[Command Line Args xxxx]` `.cws` compatibility warning.
- **v0.0.89:** Externalized embedded HTML, CSS, and client-side JavaScript from all 9 extension webviews (`buildSettingsPanel.ts`, `buildOptionsPanel.ts`, `homePanel.ts`, `cviCpuStripchartPanel.ts`, `cviColorValueService.ts`, and `cviContextToolsService.ts`) into `media/webviews/<panel>/{index.html,styles.css,client.js}` loaded via `webview.asWebviewUri()` (`webviewUtils.ts`), enforced strict `script-src 'nonce-...'` CSP with `addEventListener`/event delegation instead of inline `on*` handlers, and added `webviewAssets.test.ts`.
- **v0.0.90:** Replaced the nested `silent` + `tb *ReportUPError+247` + `return` GDB trap with dynamic Python breakpoints (`cvi_install_runtime_traps` in `data/scripts/cvi_gdb_hooks.py`) resolving CVI's central runtime-error dispatcher and `ReportRuntimeError` across 32-bit and 64-bit `cvirte.dll`/`instrsup.dll`; fixed `cppdbg` pause loss, `FATAL` (`severity=3`) classification, static-library string/check popup bypasses, split DAP output buffering, raw `SIGSEGV` highlighting (`CviResourceTrackerService`), and `0x0000...` interrupt regex false positives (`CviDebugSessionStateService`, `CviThreadTrackerService`).

---

## 6. Forward-Looking Engineering Hypotheses & Roadmap

This roadmap outlines strategic technical hypotheses for future enhancements to code efficiency, architecture, and developer experience.

```mermaid
flowchart TD
    H1["Hypothesis 1: AST Project Model & Incremental Flushing"] --> H2["Hypothesis 2: Precompiled Header (PCH) Cache Engine"]
    H2 --> H3["Hypothesis 3: Native UIR Visual Preview via Webview"]
    H3 --> H4["Hypothesis 4: Distribution Packaging (.cds Engine)"]
    H4 --> H5["Hypothesis 5: Static Analysis & clang-tidy Integration"]
```

### 6.1 Hypothesis 1: AST Project Model & Incremental Flushing
- **Current State:** INI documents are parsed from and serialized to disk text via `IniDocument.parse(readText(path))` upon every query or mutation.
- **Hypothesis:** Introducing an in-memory Abstract Syntax Tree (AST) cache with a dirty-marking transaction queue for `.prj` and `.cws` files would eliminate repeated disk I/O during heavy operations (such as batch moves, mass file exclusions, or folder reordering).
- **Architecture:** `CviProjectSession` maintaining memory-resident ASTs with debounce-flushing (e.g. 500 ms) and file watcher synchronization.

### 6.2 Hypothesis 2: Precompiled Header (PCH) Cache Engine in Ninja Pipeline
- **Current State:** In the Ninja engine, Clang processes system headers (`cvirte.h`, `userint.h`, `utility.h`, `ansi_c.h`) per compilation unit unless the user explicitly configured a `.pch` file in project build options.
- **Hypothesis:** Automated generation and management of a global precompiled header for standard CVI runtime includes can reduce cold build times by 40–60% across large projects with dozens of `.c` files.
- **Feasibility:** High. `clang.exe -cc1` natively supports `-emit-pch` and `-include-pch`. `cviNinjaGenerator.ts` can generate a synthetic `cvi_precompiled.pch` in `.build/<Config>/` as an implicit dependency for all translation units.

### 6.3 Hypothesis 3: Native UIR (User Interface Resource) Visual Preview via Webview
- **Current State:** Editing and inspecting `.uir` user interface files requires launching the external CVI IDE (`Open Panel in CVI`).
- **Hypothesis:** Leveraging the reverse-engineered binary `.uir` specifications established in the sister repository `UIRtools` to render an interactive SVG/HTML5 visual canvas directly within a VS Code Webview panel.
- **Value:** Complete independence from the legacy NI CVI IDE for UI layout inspection, control ID verification, and callback signature validation.

### 6.4 Hypothesis 4: CVI Distribution Packaging (`.cds`) Integration
- **Current State:** Target building produces `.exe`, `.dll`, or `.lib` binaries, but distribution generation (installers, MSI packages, NI Package Manager `.nipkg`) requires external tooling.
- **Hypothesis:** Parsing CVI distribution files (`.cds`) to automate build and packaging of production installers directly from VS Code via CLI or msi generation scripts.

### 6.5 Hypothesis 5: Static Analysis & Clang-Tidy Modernization Bridge
- **Current State:** Compiler warnings are captured from Clang 3.3 runtime output.
- **Hypothesis:** Since CVI discrete builds emit complete compile commands (`compile_commands.json` exportable from Ninja via `ninja -t compdb`), modern LLVM `clang-tidy` can be run against CVI projects to offer modernize checks, security audits, and dead-code detection without altering legacy build flags.

- **v0.0.61 – v0.0.71:** Automatic workspace sidebar/output reveal, lazy Debug Output channel, accurate incremental Ninja dependencies (`writeFileIfChanged`) and C/Pre/Post build step semantics, concise NI IDE-style Ninja output, `Compile File` (`Ctrl+F7`), GitHub Copilot Language Model Tools (`cvi_compile_file`, `cvi_build_project`, `cvi_get_toolchain_info`), VS Code Task Provider (`cvi`), standalone `cvi-build` CLI, `F11` step-into `--readnow`, simplified `<name>.code-workspace` & single-button Run/Debug sidebar UX, third-party license compliance (`THIRD_PARTY_NOTICES.md`, `licenses/`), and full CVI 2015 (`1500`/`1501`), CVI 2017 SP1 (`1701`), and CVI 2026 (`2600`) profile support alongside startup pack/discovery performance optimizations.
- **v0.0.72 – v0.0.77:** Workspace Trust gating & Restricted Mode (`limited`) support, untitled-workspace save prompt fixes, per-project isolated `.build.<project_name>` folders (with Windows `+H` hiding), native `.cws` `[Build Dependencies xxxx]` and drag-and-drop/keyboard project reordering, MSVC/Windows Kits removal from IntelliSense in favor of NI `SDKHeaderFiles` + `_CVI_`, `%CVITARGETNAME%` extension parity, and `-m32`/`-m64` Clang `compilerArgs` preventing `ms-vscode.cpptools` Output focus stealing.
- **v0.0.78 – v0.0.80:** Sidebar-driven **Target Settings** redesign (`Application`, `Runtime`, `Version & Signing` with **Preview substitutions** & **Macro Reference…**, `Build steps`, `Run & Debug`, `Dependencies`, `Misc`), bottom sticky **Save Now** with per-config diff isolation, Batch Build custom config support with name/bitness/Debug-Release dependency matching + fallback, and Ninja `resources.in.rc` / `manifest.xml` / `-console` / `-timestamp` / `instrsup*.lib` parity.
- **v0.0.81 – v0.0.85:** Responsive narrow-viewport top tab strip and `32×32` icon preview alignment; pure-Node PE `VS_FIXEDFILEINFO` 4-part `%cvi_ver` reader (`peVersionReader.ts`); disposable `compile.exe` `%company` probe cached in `globalState` (`cviCompanyProbe.ts`); complete single-pass CVI date/time format specifiers (`%H`, `%I`, `%M`, `%S`, `%nf`, `%p`, `%b`/`%B`, `%m`, `%d`, `%j`, `%a`/`%A`, `%w`, `%U`/`%W`, `%Y`/`%y`, `%x`/`%X`/`%c` with Windows regional formats via `win32Utils.ts`, `%z`/`%Z`, `%%`, `#` modifier); native `.prj` `Increment Version Numbers` 8-bit mask with Release auto-increment rebuild/bump; Target Settings divergence highlighting in *All Configurations*; OutputChannel auto-scroll wrapper (`outputAutoScroll.ts`); and removal of the false-positive `[Command Line Args xxxx]` `.cws` compatibility warning.
- **v0.0.89:** Externalized embedded HTML, CSS, and client-side JavaScript from all 9 extension webviews (`buildSettingsPanel.ts`, `buildOptionsPanel.ts`, `homePanel.ts`, `cviCpuStripchartPanel.ts`, `cviColorValueService.ts`, and `cviContextToolsService.ts`) into `media/webviews/<panel>/{index.html,styles.css,client.js}` loaded via `webview.asWebviewUri()` (`webviewUtils.ts`), enforced strict `script-src 'nonce-...'` CSP with `addEventListener`/event delegation instead of inline `on*` handlers, and added `webviewAssets.test.ts`.
- **v0.0.90:** Replaced the nested `silent` + `tb *ReportUPError+247` + `return` GDB trap with dynamic Python breakpoints (`cvi_install_runtime_traps` in `data/scripts/cvi_gdb_hooks.py`) resolving CVI's central runtime-error dispatcher and `ReportRuntimeError` across 32-bit and 64-bit `cvirte.dll`/`instrsup.dll`; fixed `cppdbg` pause loss, `FATAL` (`severity=3`) classification, static-library string/check popup bypasses, split DAP output buffering, raw `SIGSEGV` highlighting (`CviResourceTrackerService`), and `0x0000...` interrupt regex false positives (`CviDebugSessionStateService`, `CviThreadTrackerService`).

---

## 7. Mandatory Operational Protocols

For all development sessions, the following operational protocol is **strictly mandatory**:

1. **Incremental Versioning:** Every development turn that modifies code MUST increment the build version in `package.json` (e.g. `0.0.50` $\rightarrow$ `0.0.51`).
2. **Synchronous Validation:** Validate changes by running:
   ```pwsh
   npm run compile && npm test
   ```
   All unit tests (currently 161 tests across 25 suites) must pass with zero failures:
   ```pwsh
   npm run compile && node --test out/test/unit/*.test.js
   ```
3. **Packaging:** Generate the VSIX package without creating Git tags:
   ```pwsh
   npx @vscode/vsce package --no-git-tag-version
   ```
4. **Local Installation:** Install the generated `.vsix` into the user's `LabWindows` VS Code profile:
   ```cmd
   cmd /c install.bat
   ```
5. **Local Git Commit (NO PUSH):** Commit all changes locally with a descriptive message. **NEVER push to remote (`git push` is forbidden)**:
   ```pwsh
   git add .
   git commit -m "Descriptive summary of changes (v0.0.x)"
   ```
6. **Walkthrough Documentation:** Generate or update a walkthrough artifact summarizing modifications, test outcomes, and user-facing improvements.

- **v0.0.61 – v0.0.71:** Automatic workspace sidebar/output reveal, lazy Debug Output channel, accurate incremental Ninja dependencies (`writeFileIfChanged`) and C/Pre/Post build step semantics, concise NI IDE-style Ninja output, `Compile File` (`Ctrl+F7`), GitHub Copilot Language Model Tools (`cvi_compile_file`, `cvi_build_project`, `cvi_get_toolchain_info`), VS Code Task Provider (`cvi`), standalone `cvi-build` CLI, `F11` step-into `--readnow`, simplified `<name>.code-workspace` & single-button Run/Debug sidebar UX, third-party license compliance (`THIRD_PARTY_NOTICES.md`, `licenses/`), and full CVI 2015 (`1500`/`1501`), CVI 2017 SP1 (`1701`), and CVI 2026 (`2600`) profile support alongside startup pack/discovery performance optimizations.
- **v0.0.72 – v0.0.77:** Workspace Trust gating & Restricted Mode (`limited`) support, untitled-workspace save prompt fixes, per-project isolated `.build.<project_name>` folders (with Windows `+H` hiding), native `.cws` `[Build Dependencies xxxx]` and drag-and-drop/keyboard project reordering, MSVC/Windows Kits removal from IntelliSense in favor of NI `SDKHeaderFiles` + `_CVI_`, `%CVITARGETNAME%` extension parity, and `-m32`/`-m64` Clang `compilerArgs` preventing `ms-vscode.cpptools` Output focus stealing.
- **v0.0.78 – v0.0.80:** Sidebar-driven **Target Settings** redesign (`Application`, `Runtime`, `Version & Signing` with **Preview substitutions** & **Macro Reference…**, `Build steps`, `Run & Debug`, `Dependencies`, `Misc`), bottom sticky **Save Now** with per-config diff isolation, Batch Build custom config support with name/bitness/Debug-Release dependency matching + fallback, and Ninja `resources.in.rc` / `manifest.xml` / `-console` / `-timestamp` / `instrsup*.lib` parity.
- **v0.0.81 – v0.0.85:** Responsive narrow-viewport top tab strip and `32×32` icon preview alignment; pure-Node PE `VS_FIXEDFILEINFO` 4-part `%cvi_ver` reader (`peVersionReader.ts`); disposable `compile.exe` `%company` probe cached in `globalState` (`cviCompanyProbe.ts`); complete single-pass CVI date/time format specifiers (`%H`, `%I`, `%M`, `%S`, `%nf`, `%p`, `%b`/`%B`, `%m`, `%d`, `%j`, `%a`/`%A`, `%w`, `%U`/`%W`, `%Y`/`%y`, `%x`/`%X`/`%c` with Windows regional formats via `win32Utils.ts`, `%z`/`%Z`, `%%`, `#` modifier); native `.prj` `Increment Version Numbers` 8-bit mask with Release auto-increment rebuild/bump; Target Settings divergence highlighting in *All Configurations*; OutputChannel auto-scroll wrapper (`outputAutoScroll.ts`); and removal of the false-positive `[Command Line Args xxxx]` `.cws` compatibility warning.
- **v0.0.89:** Externalized embedded HTML, CSS, and client-side JavaScript from all 9 extension webviews (`buildSettingsPanel.ts`, `buildOptionsPanel.ts`, `homePanel.ts`, `cviCpuStripchartPanel.ts`, `cviColorValueService.ts`, and `cviContextToolsService.ts`) into `media/webviews/<panel>/{index.html,styles.css,client.js}` loaded via `webview.asWebviewUri()` (`webviewUtils.ts`), enforced strict `script-src 'nonce-...'` CSP with `addEventListener`/event delegation instead of inline `on*` handlers, and added `webviewAssets.test.ts`.
- **v0.0.90:** Replaced the nested `silent` + `tb *ReportUPError+247` + `return` GDB trap with dynamic Python breakpoints (`cvi_install_runtime_traps` in `data/scripts/cvi_gdb_hooks.py`) resolving CVI's central runtime-error dispatcher and `ReportRuntimeError` across 32-bit and 64-bit `cvirte.dll`/`instrsup.dll`; fixed `cppdbg` pause loss, `FATAL` (`severity=3`) classification, static-library string/check popup bypasses, split DAP output buffering, raw `SIGSEGV` highlighting (`CviResourceTrackerService`), and `0x0000...` interrupt regex false positives (`CviDebugSessionStateService`, `CviThreadTrackerService`).

---
*End of `PROJECT_ROADBOOK.md`*
