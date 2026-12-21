# Changelog

All notable changes to the "LabWindows/CVI Tools" extension will be documented in this file.

## [0.1.2] - 2026-12-21

### Fixed & Improved
- **Suppress `ms-vscode.cpptools` `cppStandard` Downgrade Warning & Protect Output Panel (`src/services/cviCppToolsService.ts`, `src/services/cviWorkspaceService.ts`, `src/utils/outputAutoScroll.ts`, `src/extension.ts`)**:
  - Always set `cppStandard` to `'c++14'` in generated `.vscode/c_cpp_properties.json`, `provideConfigurations()`, workspace `C_Cpp.default.cppStandard`, and `.code-workspace` templates so `ms-vscode.cpptools` no longer falls back to `'c++17'` and logs downgrade warnings when querying NI CVI's Clang 3.3 frontend.
  - Deduplicated startup `cppTools.sync()` by adding a `skipSync` parameter to `autoRepairStaleProviderSelection()` when startup immediately executes `sync()`.
  - Added `isCpptoolsOutputChannelDocument()` and a time-bounded `installStartupOutputChannelGuard()` that restores the `LabWindows/CVI` Output channel (preserving editor focus) if `ms-vscode.cpptools` switches the Output panel to a C/C++ channel during startup.
- **Outline Declaration-to-Implementation Navigation (`src/services/cviSymbolService.ts`, `src/providers/cviFileSymbolsProvider.ts`, `src/extension.ts`, `package.json`)**:
  - Added `CviSymbolService.findImplementation()` to resolve a function declaration to its matching definition in the same file first, then across project/workspace `.c` files (prioritizing matching header/source basenames).
  - Double-clicking a declaration in the `Outline` view now jumps straight to its implementation, and declarations expose a new **Go to Implementation** context menu action (`labwindowsCvi.goToFileSymbolImplementation`).
- **Cleaner Build Configuration Picker (`src/services/cviBuildService.ts`)**:
  - Removed legacy `compile.exe -<mode>` and `-config="..."` CLI strings from `selectBuildMode()` QuickPick descriptions regardless of active build engine (Ninja or Legacy).
- **`Ctrl+Shift+B` Build Keybinding (`package.json`)**:
  - Mapped `Ctrl+Shift+B` (`Cmd+Shift+B` on macOS) to `labwindowsCvi.build` when `labwindowsCvi.activeProjectExists && !inDebugMode` so active CVI projects build with the extension instead of triggering CMake tasks.

### Testing
- Updated and added unit tests covering `cppStandard: 'c++14'`, startup `sync()` deduplication, `isCpptoolsOutputChannelDocument()` / `installStartupOutputChannelGuard()`, `findImplementation()` and Outline double-click jump, cleaned configuration picker descriptions, and the `ctrl+shift+b` keybinding.

## [0.1.1] - 2026-12-18

### Fixed & Improved
- **Complete Legacy NI Modal Dialog Suppression in GDB (`data/scripts/cvi_gdb_hooks.py`, `src/services/cviDebugLauncherService.ts`)**:
  - Added dynamic discovery (`_find_rte_dialog_func`) and an unconditional silent internal breakpoint (`_CviSuppressRteDialogBp` / `cvi_install_dialog_suppressor`) on CVI's modal runtime error dialog builder (`show_rte_dialog_build` -> `USER32!DialogBoxIndirectParamW`) across both 64-bit (`System32\cvirte.dll`) and 32-bit (`SysWOW64\cvirte.dll`), plus `instrsup.dll` / `cvi_lvrt.dll`.
  - Returning `Continue` (`0x3e9`) directly on entry prevents NI's legacy `FATAL RUN-TIME ERROR` / `NON-FATAL RUN-TIME ERROR` modal dialog (and its `-1` `MessageBoxW` fallback) from ever opening—even after resuming (`F5` / Continue / Step) from a paused error or when `labwindowsCvi.debug.breakOnRuntimeErrors` is disabled—keeping debugging strictly inside VS Code / GDB.
  - Fixed a 32-bit double-stop bug on `SysWOW64\cvirte.dll`: reading `caller_pc` directly from `*(esp)` / `*(rsp)` at `report_rte` entry instead of relying on `frame.older()` prevents `report_rte` from pausing a second time immediately after `central`.
- **Configurable Runtime Error Toast Setting (`package.json`, `src/services/cviResourceTrackerService.ts`)**:
  - Added `labwindowsCvi.debug.showRuntimeErrorToasts` (boolean, default `true`) to toggle VS Code toast notifications for Error and Warning messages (`FATAL`, `CHECK`, `LIB`, `ASSERT`) during GDB debugging while always preserving Output logging and inline editor highlighting.
- **CI Test & GitHub Actions Alignment (`src/test/unit/cviNinjaGenerator.test.ts`, `.github/workflows/ci.yml`)**:
  - Isolated `generates all discrete build files matching specification` with a temporary fake CVI root (`cvistart.lib`, `cvi.lib`) so `npm test` passes on CI runners without NI CVI installed, and upgraded `actions/checkout` / `actions/setup-node` to `v6` (Node.js 24 native).

### Testing
- Added unit tests for `_CviSuppressRteDialogBp` / `cvi_install_dialog_suppressor` and `debug.showRuntimeErrorToasts` (`src/test/unit/cviResourceTrackerService.test.ts`, `src/test/mockVscode.ts`).
- Extended `src/test/release/cviVersionMatrix.test.ts` (`--mode=runtime-err`) to resume with `-exec-continue` after the initial trap pause and assert `[CVI_RUNTIME_ERROR_DIALOG_SUPPRESSED]` on both x86 and x64 targets.

## [0.1.0] - 2026-12-18

### Added
- **Tools Submenu in Actions View (`src/views/quickActionsView.ts`)**:
  - Exposed the 5 utility webviews (`Character Table / Converter`, `Color Value Picker`, `Digital Filter Designer`, `Number / Bit Converter`, `Truth Table / FSM Designer`) under a collapsible `Tools` category in the `Actions` view (available with or without a loaded workspace/project).
- **Standalone Tool Logic Exports & Exhaustive Unit Tests (`media/webviews/*/client.js`, `src/test/unit/digitalFilterDesigner.test.ts`, `src/test/unit/truthTableAndTools.test.ts`)**:
  - Exported pure computation/generation functions from all 5 tool webview scripts in dual-environment mode (browser DOM + CommonJS) with zero duplicated logic.
  - Added exhaustive unit tests for `digital-filter-designer` (all 8 RBJ IIR biquad types, FIR windowed-sinc types/windows/taps/symmetry, complex math, Bode/unwrapped phase, Durand-Kerner roots, Jury triangle stability, and C code generation), `truth-table-designer` (DNF/CNF, Markdown/CSV/C lookup, Mealy/Moore FSMs), `number-bit-converter`, `character-table`, and `color-value-picker`.

### Fixed & Improved
- **Clean Tool Tab Titles & Standalone Color Picker (`src/services/cviContextToolsService.ts`, `src/services/cviColorValueService.ts`)**:
  - Removed the `CVI: ` prefix from the 5 utility webview tab titles and allowed `Insert color value` to open without an active editor (checking for an active editor only on `Insert`).
- **VS Code Styled Alerts in Visual Pack Editor (`src/jcLibEmbedded.ts`)**:
  - Replaced 13 browser `alert(...)` calls inside the Visual Pack Editor webview with `showAlert` messages handled via `vscode.window.showWarningMessage(..., { modal: true })`.
- **Outline Empty-State Reset (`src/providers/cviFileSymbolsProvider.ts`, `src/extension.ts`)**:
  - Added `syncOutlineWithEditors` across active editor and tab close events so the `Outline` card resets to its initial empty state (`No file selected`) when all C/C++ source/header windows are closed.
- **Home Page Layout & Unified Configuration Labels (`media/webviews/home/`, `src/views/homePanel.ts`, `src/extension.ts`, `src/services/cviBuildDiagnostics.ts`, `src/services/cviBuildService.ts`, `src/services/cviConfigurationService.ts`)**:
  - Aligned `Select installation` and `Check prerequisites` horizontally with the installation path field, placed the configuration tag to the right of the target type, and unified `Debug x86 / Release x86 / Debug x64 / Release x64` formatting across Home, configuration pickers, and the status bar via a shared `formatConfigurationLabel` / `modeDescription` helper.
- **Documentation & Packaging Alignment (`README.md`, `PROJECT_ROADBOOK.md`, `package.json`, `.vscodeignore`, `src/test/release/README.md`)**:
  - Aligned project documentation to `0.1.0` and the supported `2015`–`2026` LabWindows/CVI baseline, and excluded untracked local `ni/` scratch files from `.vscodeignore`.

## [0.0.91] - 2026-12-16

### Fixed & Improved
- **CVI 2015/2017 DLL Linking Compatibility (`src/model/cviVersionProfile.ts`, `src/services/cviNinjaGenerator.ts`)**:
  - Added `supportsEmbedSourceInfo` to `CviVersionProfile` (`false` for CVI 2015/2017, `true` for CVI 2019/2020/2026) and gated `-embedSourceInfo` and `-indefprot:` linker flags so Ninja DLL debug builds succeed cleanly on `cvilink.exe` 2015 and 2017.
- **Exact-Entry GDB Hook for `SetEnableResourceTracking` (`data/scripts/cvi_gdb_hooks.py`)**:
  - Replaced the qualified `cvirte!SetEnableResourceTracking` pending breakpoint with `_install_set_enable_resource_tracking_hook()` on `cvirte.dll` load targeting the exact entry address (`*addr`), preventing GDB's x86 prologue skip (`push %ebp; mov %esp, %ebp`) from misreading the return address instead of the `enable` argument on 32-bit targets.

### Testing
- **Tracked Multi-Version Fixtures & Pre-Release Matrix (`test-fixtures/`, `src/test/release/`)**:
  - Migrated official IDE-generated fixtures (`exe_YYYY`, `con_YYYY`, `dll_YYYY`, `lib_YYYY` for CVI 2015, 2017, 2019, 2020, 2026) into `test-fixtures/` (excluding build artifact directories) and updated unit/e2e test paths.
  - Added on-demand `npm run test:release` matrix verifying Discovery, IntelliSense, Ninja + `compile.exe` builds across all configurations, PE/COFF bitness/subsystem/exports, and headless GDB/DWARF/Resource-Tracking/Multi-thread/Runtime-Trap verification across all 5 NI CVI installations.

## [0.0.90] - 2026-12-14

### Fixed & Improved
- **Reliable GDB Interception for CVI Runtime & Static Library Errors (`data/scripts/cvi_gdb_hooks.py`, `src/services/cviDebugLauncherService.ts`, `src/services/cviResourceTrackerService.ts`)**:
  - Removed the broken nested `silent` / `tb *ReportUPError+247` / `return` / `continue` command block that emitted incomplete GDB MI2 `*stopped` records dropped by `cppdbg` (`OpenDebugAD7`), which previously left VS Code stuck in the Running state without a Call Stack or source line highlight.
  - Added `cvi_install_runtime_traps` in `cvi_gdb_hooks.py` to dynamically inspect loaded CVI runtime DLLs (`cvirte.dll` and `instrsup.dll`, both 64-bit and 32-bit) at runtime and hook both the central runtime-error dispatcher and `ReportRuntimeError` (plus `_UPLibBreakpoint` / `CVIAssert`), intercepting internal library/static-library validation checks such as `Fmt` / `_UPLibChkString` (`"Attempt to read beyond end of string."` / `"Uninitialized string."`) cleanly in GDB before NI's modal `DialogBoxIndirectParamW` popup appears.
  - Fixed severity classification (`severity == 3` -> `FATAL`, `1`/`2` -> `CHECK`), emitted atomic `[CVI_RUNTIME_ERROR]` records, buffered split DAP `output` events in `CviResourceTrackerService` so alerts always show full error details, supported out-of-order `stopped` / `output` line highlighting across deeper user frames (`levels: 25`), and handled raw hardware exceptions (e.g., `SIGSEGV`) when User Protection is disabled.
  - Fixed `isInterruptSignalDescription` in `CviDebugSessionStateService` and `CviThreadTrackerService` (`\b0x0+\b` instead of substring `0x0`) so 64-bit addresses such as `0x00007ff8...` in breakpoint notifications are never misclassified as transient `Signal 0` interrupts.

## [0.0.89] - 2026-12-12

### Added & Fixed (including v0.0.86–v0.0.88 build & target parity)
- **Static Library & Dynamic Link Library Target Settings (`src/views/buildSettingsPanel.ts`, `src/model/cviTargetSettings.ts`)**:
  - Added dedicated Target Settings layouts for **Static Library** (Library page + Build steps/Dependencies/Misc) and **Dynamic Link Library** (Dynamic Library page with `(TbD: Unsupported)` badges and Legacy option hiding).
- **Ninja `cviprelink.exe`, DLL Import-Library Sync & Static Library Cleanup (`src/services/cviNinjaGenerator.ts`, `src/services/cviDiscreteBuildService.ts`, `src/cli/cviCli.ts`, `src/utils/cviInstallationDiscovery.ts`)**:
  - Integrated `cviprelink.exe` discovery and Ninja DLL export prelinking alongside `syncDllImportLibrary()`, `resolveDllImportLibPaths()`, and `resolveDllCopyDestinations()` (copying DLLs to configured destinations, synchronizing `msvc`/`msvc64` import libraries, removing stale `.lib` files on zero-export DLLs, and matching behavior in `cvi-build` CLI).
  - Added `cleanStaticLibraryMsvcOutputs()` to clean architecture-specific `msvc`/`msvc64` static library copies cleanly.

### Refactored & Improved
- **Externalized Webview Assets & Strict Nonce CSP (`src/utils/webviewUtils.ts`, `media/webviews/*`)**:
  - Extracted embedded HTML, CSS, and client-side JavaScript from all 9 extension webviews (`buildSettingsPanel.ts`, `buildOptionsPanel.ts`, `homePanel.ts`, `cviCpuStripchartPanel.ts`, `cviColorValueService.ts`, and the 4 context tools in `cviContextToolsService.ts`) into dedicated `index.html`, `styles.css`, and `client.js` files under `media/webviews/<panel>/`.
  - Loaded external stylesheets and scripts via `webview.asWebviewUri()` with `localResourceRoots` restricted to `media/`, passing initial dynamic payloads safely through JSON `<script id="cvi-initial-state" type="application/json">` tags (`safeScriptJson`).
  - Enforced `script-src 'nonce-...'` Content Security Policy across all 9 webviews, replacing inline `onclick`/`onchange`/`oninput` HTML attributes in `buildOptionsPanel` and `cviCpuStripchartPanel` with `addEventListener` and event delegation.
  - Added `src/test/unit/webviewAssets.test.ts` validating all 9 asset bundles, `client.js` syntax compilation via `vm.Script`, CSP compliance, and external asset rendering alongside updated `BuildSettingsPanel` unit tests.

## [0.0.85] - 2026-12-09

### Fixed & Improved
- **Automatic Bottom Scrolling for Output Channels (`outputAutoScroll.ts`, `extension.ts`)**:
  - Wrapped both `LabWindows/CVI` and `LabWindows/CVI Build Trace` output channels with `createAutoScrollingOutputChannel()`, updating `selection` and calling `revealRange()` via `onDidChangeTextDocument`, throttled trailing timers, and `onDidChangeVisibleTextEditors` / `show()` hooks so both Ninja and Legacy builds continuously scroll to the latest lines and jump to the bottom when switching to `Build Trace`.
- **Native `.cws` Compatibility False-Positive Fix (`cviParser.ts`)**:
  - Removed the false-positive `[Command Line Args xxxx] duplicates per-configuration ...` warning in `inspectWorkspaceCompatibility()` on valid NI CVI `.cws` files that mirror active run settings alongside `[Default Build Config xxxx <mode>]`.
  - Added genuine duplicate section-header detection (`appears more than once in workspace.`) while retaining checks for missing required sections, unexpected `External Process Path` compatibility keys, and non-CVI path representations.

## [0.0.84] - 2026-12-09

### Added & Fixed
- **Windows Regional Date/Time Formatting & Macro Casing (`win32Utils.ts`, `cviTargetSettings.ts`)**:
  - Implemented `formatWindowsLocalDate()`, `formatWindowsLocalTime()`, and `formatWindowsLocalDateTime()` reading Windows Control Panel short/long regional patterns for `%x`, `%X`, and `%c`, and preserved user-visible casing for `%configname` and `%rel_dbg` (including custom configurations).
- **Single-Backslash RC Include Paths & Full Status Bar (`cviNinjaGenerator.ts`, `extension.ts`)**:
  - Normalized resource include paths in `resources.in.rc` and completed Status Bar build/run/config/target quick controls alongside custom configuration sync fixes (`cviConfigurationService.ts`, `cviBuildOptionsModel.ts`).
- **Target Settings Divergence Highlighting (`buildSettingsPanel.ts`)**:
  - Added divergence detection (`computeTargetSettingsDivergence`) when editing *All Configurations*, highlighting fields whose values differ across configurations while preserving unchanged numeric versions.

## [0.0.83] - 2026-12-07

### Added & Fixed
- **Complete CVI Date/Time Macro Engine (`cviTargetSettings.ts`, `buildSettingsPanel.ts`)**:
  - Implemented single-pass macro substitution supporting `%%` escaping, `#` leading-zero removal (`%#S`, `%#m`, etc.), `%nf`/`%f` fractional seconds (`1..20` digits, default `3`), and all CVI absolute date/time specifiers (`%H`, `%I`, `%M`, `%S`, `%p`, `%b`, `%B`, `%m`, `%d`, `%j`, `%a`, `%A`, `%w`, `%U`, `%W`, `%Y`, `%y`, `%x`, `%X`, `%c`, `%z`, `%Z`) across `.rc`/`.prj` generation and WebView **Preview substitutions** (with an expanded **Macro Reference…** dialog).
- **Native `.prj` `Increment Version Numbers` 8-Bit Mask (`cviTargetSettings.ts`)**:
  - Encoded/decoded Target Settings `+` auto-increment flags into CVI's native `Increment Version Numbers = <n>` key (`bits 0..3` = File, `bits 4..7` = Product), keeping `Numeric File Version` and `Numeric Prod Version` clean in `.prj` (e.g. `"1,0,0,0"`, `Increment Version Numbers = 140` $\leftrightarrow$ `1.0.0+.0+` / `1.0.0.0+`).

## [0.0.82] - 2026-12-07

### Fixed
- **Target Settings WebView Script Fix (`buildSettingsPanel.ts`, `cviBuildActions.test.ts`)**:
  - Fixed a JavaScript `SyntaxError: Invalid regular expression: /+/g` caused by `.replace(/\+/g,'')` inside the TypeScript HTML template literal (replaced with backslash-free `.split('+').join('')`) and added `new vm.Script(...)` validation to unit tests.

## [0.0.81] - 2026-12-07

### Added & Fixed
- **Responsive Target Settings & Icon Preview Alignment (`buildSettingsPanel.ts`)**:
  - Switched `.settings-shell` to a stacked vertical layout with a flattened horizontal top tab strip below `900px` (`@media(max-width:900px)`) and centered `#iconPreviewBox` (`34×34` frame) inline with the `Application icon file` input and `Browse…` button.
- **4-Part PE `%cvi_ver` & Persistent `%company` Probe (`peVersionReader.ts`, `cviCompanyProbe.ts`, `cviInstallationService.ts`, `extension.ts`)**:
  - Added pure-Node PE `VS_FIXEDFILEINFO` reader (`readPeFileVersion`) acquiring `cvi.exe` 4-part file version (`%cvi_ver`) at startup without spawning subprocesses.
  - Added on-the-fly `compile.exe` probe (`probeCviCompanyName`) to acquire license `%company` metadata into `context.globalState` (on startup when missing and on every explicit installation selection), automatically cleaning up temporary build directories and falling back to `""` when unavailable.
- **Release Version `+` Auto-Increment (`cviTargetSettings.ts`, `cviDiscreteBuildService.ts`, `cviBuildService.ts`)**:
  - Forced Release rebuilds when auto-increment markers are active, emitted pre-increment integer tuples into `FILEVERSION`/`PRODUCTVERSION` and `%f1`–`%f4`/`%p1`–`%p4`, and incremented marked fields only after successful Release builds.

## [0.0.80] - 2026-12-07

### Added & Improved
- **Executable Target Settings UI & Ninja Runtime/RC Parity (`buildSettingsPanel.ts`, `cviTargetSettings.ts`, `cviNinjaGenerator.ts`)**:
  - Redesigned **Target Settings** header (`Target Settings` + full project path, removed redundant project pill/config subtitle/`targetType` selector) and split Executable pages into **Application** (with live `32×32` `.ico` preview and `Application title` → `STRINGTABLE 65535`), **Runtime**, **Version & Signing** (**Preview substitutions** + **Macro Reference…** + `(TbD: unsupported)` tags), **Build steps**, **Run & Debug**, **Dependencies**, and **Misc**.
  - Aligned Ninja `link_options.txt`, `manifest.xml`, and `resources.in.rc` with NI CVI 2020 artifacts (`instrsup_start.lib`/`instrsup.lib`, `-console`, `-timestamp` immediately after `-arch`, `1 24` vs `2 24` SxS manifests, and macro-expanded `VS_VERSION_INFO` without hardcoded defaults).

## [0.0.79] - 2026-12-04

### Fixed & Cleaned Up
- **Per-Config Target Settings Save Isolation & UI Cleanup (`buildSettingsPanel.ts`, `cviParser.ts`)**:
  - Added `baselineTarget` / `baselineSettings` diffing in *All Configurations* mode so only modified fields propagate across configurations while preserving per-config `Comments` and custom run/build steps; removed `Overview`, `Native Project Storage`, `build order` references, and redundant scope headers, and renamed `Diagnostics` to `Misc`.

## [0.0.78] - 2026-12-04

### Added & Improved
- **Sidebar Target Settings, Batch Custom Configs & Dependency Fallback (`buildSettingsPanel.ts`, `cviBuildOptionsModel.ts`, `cviBuildService.ts`, `cviDiscreteBuildService.ts`)**:
  - Redesigned **Target Settings** with a left vertical category sidebar, live configuration-list syncing when custom configs change externally, and a sticky bottom **Save Now** button.
  - Added custom build configurations to **Batch Build**, implemented dependency matching by name + bitness + Debug/Release with matching standard-mode fallback (`resolveDependencyBuildConfiguration`), and standardized build headers (`Building <Project.prj>  [<Config>]`, `Batch building configuration: <Config> =========`).

## [0.0.77] - 2026-12-03

### Fixed
- **Prevent `ms-vscode.cpptools` Output Focus Stealing on `x32 <-> x64` Switches (`cviCppToolsService.ts`, `cviWorkspaceService.ts`, `extension.ts`)**:
  - Emitted `"compilerArgs": ["-m64"]` (for 64-bit modes) or `["-m32"]` (for 32-bit modes) alongside NI `clang.exe` in `.vscode/c_cpp_properties.json`, aligning `clang.exe`'s reported target triple (`x86_64-pc-win32` vs `i686-pc-win32`) with `intelliSenseMode` so `ms-vscode.cpptools` no longer raises architecture-mismatch warnings when switching `x32 <-> x64`.
  - Set `"enableConfigurationSquiggles": false` in the managed `.vscode/c_cpp_properties.json` and configured `'C_Cpp.configurationWarnings': 'disabled'` in workspace settings / companion `.code-workspace` files to prevent `C/C++ Configuration Warnings` from stealing Output panel focus away from `LabWindows/CVI`.
  - Added explanatory JSDoc header comments on modified classes, interfaces, and functions.

## [0.0.76] - 2026-12-03

### Fixed & Refactored
- **Target Filename Extension in `%CVITARGETNAME%` & Centralized Macro Context (`cviMacroService.ts`, `cviDiscreteBuildService.ts`, `cviBuildService.ts`, `cviBuildStepService.ts`)**:
  - Fixed `CVITARGETNAME` in `cviMacroService.ts` so it always includes the full filename and extension (e.g. `App.exe`, `MyDll.dll`, `MegaLib64_debug.lib`) — matching NI LabWindows/CVI's native `@set CVITARGETNAME=...` and fixing post-build actions referencing `%CVITARGETNAME%`.
  - Added unified `ensureFilenameWithExtension()` and `createProjectMacroContext()` helpers in `cviMacroService.ts`, eliminating duplicated extension-normalization and `macroContext` construction across `cviDiscreteBuildService.ts` and `cviBuildService.ts`.
  - Made `macroContext` lazy in `cviBuildService.ts` strictly for the legacy `!nativeBuildActions` fallback (since `compile.exe` natively handles `.prj` build steps and macros internally).
  - Added explanatory JSDoc header comments across classes, interfaces, and methods touched in all four services.

## [0.0.75] - 2026-12-03

### Added & Fixed
- **Windows `Hidden` (`+H`) Attribute on `.build.<project>` Directories (`package.json`, `pathUtils.ts`, `cviNinjaGenerator.ts`, `cviBuildStepService.ts`)**:
  - Added setting `labwindowsCvi.hideBuildDirectory` (`boolean`, default `true`) and shared helper `ensureProjectBuildDirectory()` so generated `.build.<project>` root folders automatically receive the Windows `Hidden` (`+H`) attribute (without recursing into child build artifacts), allowing backup tools filtering hidden folders to skip temporary build directories.
- **Workspace Trust Welcome View Fix (`package.json`)**:
  - Fixed `viewsWelcome` conditions in `package.json` from `!workspaceTrusted`/`workspaceTrusted` to VS Code's native `!isWorkspaceTrusted`/`isWorkspaceTrusted` context keys so trusted folders never show the *"Restricted Mode is active... Trust Folder"* prompt when empty or loading.
- **Keyboard Reordering for Projects & Folders (`cviWorkspaceService.ts`, `extension.ts`, `package.json`)**:
  - Extended `labwindowsCvi.moveItemUp` / `labwindowsCvi.moveItemDown` (`Alt+Up` / `Alt+Down`) with `treeView.selection[0]` fallback and `ProjectNode` support (`moveProjectUp()` / `moveProjectDown()`), plus `Move Up` / `Move Down` context menu actions on `cviProject` items (while keeping alphabetical sorting for files inside each folder).
- **Build Settings Logging & Unused DLL Tab Cleanup (`cviProjectSettingsService.ts`, `buildSettingsPanel.ts`, `quickActionsView.ts`, `extension.ts`)**:
  - Routed `[CVI] Project build settings saved natively: <project>` to the `LabWindows/CVI Build Trace` output channel instead of the main `LabWindows/CVI` output channel.
  - Removed the unused **DLL** tab and its sections/dialogs from `BuildSettingsPanel`, while merging native target updates in `applyNativeTargetSettings()` to preserve existing `.prj` DLL properties.

## [0.0.74] - 2026-12-03

### Fixed
- **IntelliSense MSVC / Windows Kits Removal & `_CVI_` Macro Alignment (`cviCppToolsService.ts`)**:
  - Removed `findMsvcCompatibilityIncludeDirectories()` and `findWindowsKitIncludeDirectories()` so `.vscode/c_cpp_properties.json` and the `cppTools` provider no longer scan Visual Studio / MSVC build-numbered paths or `Windows Kits` / `Microsoft SDKs`.
  - Updated `defaultDefines()` and `resolveActiveIntelliSenseContext()` to define `_CVI_=<version>` (resolved via `resolveCviVersionMacro()`, matching the active CVI installation / project version) alongside `_NI_mswin_=1` and `_NI_i386_` / `_NI_x64_`, activating the native `#ifndef _CVI_ // EXCLUDED BY CVI` guards in NI's `SDKHeaderFiles\8.1`.
  - Configured IntelliSense to rely exclusively on NI `SDKHeaderFiles\8.1` (`sdkHeaderPath`) and updated `diagnose()` accordingly.

## [0.0.73] - 2026-12-03

### Fixed & Added
- **Shared CVI & NI SDK Header Paths for IntelliSense (`cviCppToolsService.ts`)**:
  - Included `National Instruments\Shared\CVI\Include` (exact and recursive `/**`), `Shared\CVI\toolslib\custctrl` / `custsupp`, `Shared\CVI\instr`, `ProgramData\National Instruments\<CVI|label>\include|instr`, NI `sdkHeaderPath`, and IVI/VISA include paths in both managed `.vscode/c_cpp_properties.json` configurations and the custom `cppTools` configuration provider.
- **VS Code Crash Fix on Add / Create Project in Open Workspace (`cviWorkspaceService.ts`)**:
  - Updated `registerNativeWorkspace()` to avoid overwriting an already-open `.code-workspace` file via `fs.writeFileSync` while `syncNativeLaunchConfiguration()` updates workspace configuration in VS Code, preventing file-watcher / workspace-reload crashes when adding or creating projects inside an active `.code-workspace`.
- **Single-Root Companion `.code-workspace` & Pending Trust Fix (`cviWorkspaceService.ts`, `package.json`)**:
  - Kept generated companion `.code-workspace` files single-root (`.`) by default so external sibling `.prj` folders referenced inside a `.cws` no longer cause VS Code to re-prompt for Workspace Trust on already-trusted folders; added opt-in setting `labwindowsCvi.includeExternalProjectFoldersInWorkspace` (default `false`).
  - Queued `labwindowsCvi.pendingTrustOpen` before invoking `workbench.trust.manage` from `ensureWorkspaceTrusted()` so granting trust cleanly resumes opening the target `.cws`/`.prj`.
- **Drag-and-Drop Project Reordering (`cviTreeProvider.ts`, `cviWorkspaceService.ts`, `cviParser.ts`)**:
  - Enabled dragging and dropping `ProjectNode` items onto another `ProjectNode` or onto the `WorkspaceNode` in the Workspace Explorer to reorder projects inside `.cws` files, remapping `[Workspace Header]` entries, folder/project collapse flags, `Active Project`, per-project sections, and `[Build Dependencies xxxx]` indices cleanly.

## [0.0.72] - 2026-12-03

### Fixed & Improved
- **Workspace Trust Gating & Restricted Mode Support (`package.json`, `cviWorkspaceService.ts`, `extension.ts`)**:
  - Added `"capabilities": { "untrustedWorkspaces": { "supported": "limited" } }` and welcome trust action in `package.json` so the extension remains visible in Restricted Mode rather than unloading/disappearing.
  - Gated `.cws` loading, `.code-workspace` creation, `.vscode/*` mutations, `cppTools`, and startup prerequisite checks on `vscode.workspace.isTrusted` (deferring initialization cleanly to `onDidGrantWorkspaceTrust` and aborting cleanly when trust is denied).
  - Implemented folder-first trust handshake when opening an external `.cws`/`.prj` without an existing `.code-workspace` so VS Code obtains Workspace Trust before reading `.cws` or creating `.code-workspace`.
- **Untitled Workspace Save Prompt & Startup Crash Fixes (`cviCppToolsService.ts`, `cviWorkspaceService.ts`, `extension.ts`, `jcLibEmbedded.ts`)**:
  - Restricted automatic `updateWorkspaceFolders()` in `ensureConfigurationRootInWorkspace()` strictly to open `.code-workspace` files (`scheme === 'file'`), eliminating spurious "Save workspace as `<folder> .code-workspace`" dialogs on empty windows, plain folders, and untitled workspaces.
  - Added `switchingWorkspace` + `disposed` lifecycle guards and coalesced `cppTools` sync/folder tasks so `vscode.openFolder` transitions immediately halt outgoing-window settings/UI/IntelliSense mutations.
- **Multi-Line NI INI `Compiler Defines` (`Line0001`/`Line0002`) (`cviBuildOptionsModel.ts`, `cviToolchainInfo.ts`)**:
  - Updated `readNativeBuildOptions()` and `writeNativeBuildOptions()` to reconstruct and wrap `Line0001`/`Line0002` values via `reconstructValue()` / `setPossiblyLongStringValue()`, restoring wrapped defines (such as `/DTHOR_DEBUG` in `Thor_RC4.prj`) in builds, IntelliSense, CLI, and Build Options.
- **Per-Project Isolated Build Directory (`.build.<project_name>`) (`pathUtils.ts`, `cviDiscreteBuildService.ts`, `cleanUtils.ts`, `cviBuildService.ts`, `cviCli.ts`, `cviToolchainInfo.ts`)**:
  - Stored Ninja/object/resource intermediate files under `.build.<project_name>/<config>` (while cleaning project-specific `.build.<name>` and legacy `.build` without disturbing sibling `.build.<other>` folders when multiple projects share a directory).
- **Native `.cws` `[Build Dependencies xxxx]` Support (`cviParser.ts`, `cviProjectSettingsService.ts`, `buildSettingsPanel.ts`, `cviWorkspaceService.ts`)**:
  - Implemented native reading/writing of `[Build Dependencies xxxx]` (`Number of Dependencies` + `Dependency 0001..N`) in `.cws` files, stopped creating `.vscode/labwindows-cvi-build.json`, and placed `debug.showInStatusBar: "never"` directly inside companion `.code-workspace` settings.

## [0.0.71] - 2026-12-02

### Added & Improved
- **LabWindows/CVI 2026 (`2600`) Support (`cviVersionProfile.ts`, `cviNinjaGenerator.ts`, `package.json`)**:
  - Added `CVI_2026_PROFILE` (`2600`, `LabWindows/CVI 2026`) and updated `extractNumericVersionFromText()`, `profileForNumericVersion()`, and `resolveCviVersionMacro()` so CVI 2026 projects (`.cws`/`.prj` `Version = 2600`, `CVI2026`) open without unrecognized-version warnings and emit `-D_CVI_="2600"` alongside CVI 2020+-compatible compiler/linker flags (plus `Shared\CVI\Bin\msvc[64]\ivi.lib` when installed).
- **Extension Startup Performance Optimization (`cviLibraryPackService.ts`, `jcLibEmbedded.ts`, `cviInstallationService.ts`, `cviInstallationDiscovery.ts`, `win32Utils.ts`, `cviPrerequisitesService.ts`, `extension.ts`)**:
  - Replaced repeated synchronous >15 MB JSON parsing/scanning on `cvi_pack.json` with a 4 KB header metadata reader and `.pack-seed.stamp` mtime/size guard, plus non-blocking background pack seeding.
  - Switched `CviLibraries` (`jcLibEmbedded.ts`) to lazy/on-demand database loading and delayed background warmup instead of blocking `activate()`.
  - Added short-TTL memoization (invalidated on selection and setting changes) in `CviInstallationService` and `cviInstallationDiscovery`, replaced `spawnSync('where.exe')` with a cached pure-Node `PATH` lookup in `win32Utils.ts`, ran prerequisites probes concurrently, and moved post-load IntelliSense sync and startup prerequisite checks off the blocking activation path.
- **Concise Debug & Batch Build Output (`cviDebugLauncherService.ts`, `extension.ts`, `cviBuildService.ts`)**:
  - Routed detailed GDB and runtime break-interception setup logs to **`LabWindows/CVI Build Trace`** and emitted a single `Debug started on <executable.exe>` line in `LabWindows/CVI` Output on debug session start.
  - Inserted blank separator lines between consecutive targets/configurations in `Output` and `Build Trace` during Batch Build.

## [0.0.70] - 2026-12-02

### Fixed & Improved
- **CVI 2015 SP1 (`1501`) Alignment & Clang `-cc1` Probing (`cviVersionProfile.ts`, `cviNinjaGenerator.ts`)**:
  - Updated `CVI_2015_PROFILE` to `LabWindows/CVI 2015 SP1` (`1501`) matching real CVI 2015 SP1 builds (`ni/test_2015/Test2015SP1.prj`), removing `-fno-complex` (which CVI 2015 SP1 / 2017 / 2020 Clang `-cc1` rejects with `unknown argument`), emitting `-D_CVI_="1501"` and `-D_OPENMP="200505"`, while retaining backwards recognition for `Version = 1500`.
  - Added cached `probeClangCc1Flags` (`clang.exe -cc1 --help` via `spawnSync`, keyed by path + `mtimeMs`) so optional `-cc1` compiler flags are emitted only when supported by the active Clang executable on disk.
- **IntelliSense Sync Logs in Build Trace (`cviCppToolsService.ts`, `extension.ts`)**:
  - Routed background `c_cpp_properties.json` sync/config-switch logs (`[CVI] Synchronized C/C++ IntelliSense configuration: ...` and related automatic notifications) to **`LabWindows/CVI Build Trace`**, keeping the primary `LabWindows/CVI` output channel clean.
- **Outline Variable Line Offset (`cviSymbolService.ts`)**:
  - Fixed `scanCFunctions` variable declaration offset calculation so declarations preceded by masked comment blocks or blank lines (such as `panelHandle` at line 26 of `ni/test_new/test.c`) anchor strictly to their actual identifier line/column rather than jumping to earlier comment banners.

## [0.0.69] - 2026-12-02

### Added & Improved
- **Third-Party License Compliance (`licenses/`, `THIRD_PARTY_NOTICES.md`, `README.md`)**:
  - Added `licenses/` containing verbatim official license texts for all bundled toolchain components under `bin/toolchain/`: `Apache-2.0.txt` (Ninja `1.13.2`), `GPL-3.0.txt` (GNU GDB `18.1`, GNU Binutils `objcopy.exe` `2.47`, and GPL support libraries), `LGPL-3.0.txt`, `LGPL-2.1.txt`, `GCC-RUNTIME-LIBRARY-EXCEPTION-3.1.txt`, `PSF-2.0-Python-3.9.txt`, `BSD-3-Clause.txt`, `BSD-2-Clause.txt`, `MIT.txt`, `X11-ncurses.txt`, `Zlib.txt`, and `0BSD.txt`.
  - Added `THIRD_PARTY_NOTICES.md` with an inventory of all bundled binaries and runtime DLLs plus Section 6 GPLv3 Corresponding Source provenance and written-offer details.
  - Updated `README.md` (`## License`) to link `THIRD_PARTY_NOTICES.md` and `licenses/` while keeping root `LICENSE` strictly pure MIT.

## [0.0.68] - 2026-12-02

### Added & Improved
- **LabWindows/CVI 2015 (`1500`/`1501`) & CVI 2017 SP1 (`1701`) Support (`cviVersionProfile.ts`, `cviNinjaGenerator.ts`, `cviTemplateService.ts`, `package.json`)**:
  - Added explicit `CVI_2015_PROFILE` (`1500`) alongside full recognition of NI Service Pack 1 codes **`1501`** (CVI 2015 SP1 -> `LabWindows/CVI 2015` profile) and **`1701`** (CVI 2017 SP1 -> `LabWindows/CVI 2017` profile), including `SP1` / `15.0.1` / `17.0.1` version parsing and SP1 `_CVI_` macro preservation when `.cws`/`.prj` `Version` is `1501` or `1701` under a `CVI2015`/`CVI2017` directory.
  - Updated `CviNinjaGenerator` and `resolveCviVersionMacro` to generate CVI 2015-accurate compiler and linker switches across all 4 standard configurations (`Debug`, `Release`, `Debug64`, `Release64`): emits `-fno-complex` in `CC_options.txt`, `-D_OPENMP="200505"` and `-D_CVI_="1500"` (or `"1501"` / `"1701"`), and omits 2019/2020-only switches (`-cvi-no-builtin-functions`, `-project:`, `-cvi-file-encoding=ansi`, `-fcvi-decorate-path-names`, `-fascii-in-identifiers`, `-DCVI_UTF8="1"`).
  - Updated `resolveUirTemplateVersion` and extension settings descriptions (`labwindowsCvi.projectFormatVersion`, `labwindowsCvi.uirTemplateVersion`, `labwindowsCvi.autoOpenCodeWorkspace`), and added comprehensive unit tests against the genuine `ni/test_2015` fixture (`Debug`, `Release`, `Debug64`, `Release64`).
- **UI Icon Adjustments (`package.json`, `QuickActionsView`)**:
  - Preserved refined `Build Options` (`$(settings)`) and `Actions` Build icon/tooltip adjustments.

## [0.0.67] - 2026-12-02

### Improved & Changed
- **Sidebar & Toolbar Polish (`package.json`, `extension.ts`, `QuickActionsView`)**:
  - Updated the Activity Bar title to `LabWindows/CVI Tools` and renamed the first sidebar card from `CVI Workspace` to `Workspace`.
  - Removed the dynamic build-mode (`D32`/`R32`/`D64`/`R64`) and target-type (`EXE`/`DLL`/`LIB`) icons from the `Workspace` card title bar and finalized the 9 toolbar actions in exact order: `LW/CVI Tools Home`, `Open Workspace or Project...`, `Open Recent Workspace or Project...`, `Target Settings...`, `Build Options...`, `Build / Rebuild / Clean`, `Run`, `Debug` (`$(bug)`), and `Refresh Workspace`.
  - Changed `labwindowsCvi.run` (`▶`) and its Status Bar entry to **Run only** (executes the active configuration `.exe` without building; disabled for DLL/LIB targets). Added Status Bar dimming/disabling when a target is not an EXE or Debug is selected in a Release/non-EXE configuration.
  - Updated the **Actions** sidebar (`Run` category) to place **`Run`** first (with the active `.exe` name, enabled only when the target is an Executable and exists on disk) and **`Debug`** second (with the relative `.exe` name, disabled via lock icon for `DLL`/`LIB` targets or Release configurations).
  - Removed redundant `LabWindows/CVI:` / `CVI:` prefixes from command titles and Status Bar tooltips while organizing commands cleanly under `"category": "LabWindows/CVI"`.
- **Home Panel (`src/views/homePanel.ts`)**:
  - Reviewed and integrated manual CSS/HTML improvements, fixed `.nav-button` vertical sizing and header spacing, and updated the `Build + Run` action button to `Run` (disabled when the active target is not an Executable).
- **Dynamic IntelliSense (`CviCppToolsService`)**:
  - `c_cpp_properties.json` and configuration sync now adapt dynamically to the active architecture (`windows-clang-x64` vs `windows-clang-x86`), project `Enable C99 Extensions` flag (`c99` vs `c89`), Debug/Release/bitness `#define`s, and omit `cppStandard` unless the workspace contains C++ sources.
- **Simplified Workspace Naming (`CviWorkspaceService`)**:
  - Companion workspaces are now saved as `<name>.code-workspace` instead of `<name> (workspace LabWindows).code-workspace` (while retaining backwards-compatible `.cws` resolution for existing files).

## [0.0.66] - 2026-12-01

### Fixed & Improved
- **Clean Single-Button Native Debug Sidebar UX (`CviWorkspaceService`, `CviDebugConfigurationProvider`)**:
  - Automatically generates and synchronizes a managed `"type": "cvi"` `launch` configuration (`Debug <ActiveProject> (<Config>)`) inside the companion `.code-workspace` (and workspace `launch.configurations` on project/build-mode switches) while preserving custom user launch entries.
  - Eliminated the redundant `labwindowsCvi.runView` section and VS Code's default `workbench.debug.welcome` banner ("create a launch.json file", terminal/chat hints, C/C++ docs link), placing VS Code's native **`▶ Debug`** launcher cleanly at the very top of the Debug sidebar.
  - Updated `CviDebugConfigurationProvider` to evaluate custom build configuration Debug/Release flags via `resolveBuildConfigFlags` and dynamically reflect the active project/mode name.
- **CVI Version Profile & Format Default (`cviVersionProfile.ts`, `package.json`)**:
  - Updated `resolveCviVersionProfile` so files stamped with older `Version` headers (such as `1200` from CVI 2012 / older tooling) whose `CVI Dir` explicitly points to a supported toolchain (`CVI2017`, `CVI2019`, `CVI2020`) resolve cleanly without emitting spurious fallback warnings (fixing the false warning on `ni/test_new/test_new_ws.cws`).
  - Updated default `labwindowsCvi.projectFormatVersion` from `1200` to `2000` (and active-installation fallback in `CviWorkspaceService`).

## [0.0.65] - 2026-12-01

### Fixed & Improved
- **Concise Single-File Compile Output (`CviDiscreteBuildService`)**:
  - Single-file compilation now prints `Compiling <file.c>`, any compiler warnings/errors, and finishes cleanly with `Compilation ended successfully` or `Compilation failed` (replacing project-level `Build Status (...)` and `Build complete.` summaries).
- **Dynamic Actions Panel Single-File Item (`QuickActionsView`)**:
  - Moved the single-file compile item **immediately before `Build`** under the `Build` category.
  - Refreshes automatically on active editor changes (`onDidChangeActiveTextEditor`): displays **`Compile <filename.c>`** when a `.c` file is active, and disables itself (`lock` icon, non-clickable) with `(No active .c file)` when no `.c` editor is focused.
- **`F11` (Step Into) on Indirect Function Pointer Calls (`CviDebugLauncherService`)**:
  - Added `--readnow` to `miDebuggerArgs` when launching native GDB sessions so GDB eagerly loads all DWARF compilation units and line tables (works around `cvilink.exe` omitting `DW_AT_high_pc`/`DW_AT_ranges` on `DW_TAG_compile_unit`), ensuring `F11` enters struct function-pointer calls (such as `oEng.StepperEnableSet(...)`) and cross-CU static library routines reliably.

## [0.0.64] - 2026-12-01

### Added & Improved
- **Full "Compile File" Support (`Ctrl+F7`, Ninja & Legacy)**:
  - Exposed `LabWindows/CVI: Compile File` in the Command Palette, active `.c` editor title toolbar (`$(file-binary)`), editor context menu, and the **Actions** panel (`Compile active file`).
  - Automatically saves unsaved edits and resolves the exact owning `.prj` in multi-project `.cws` workspaces (`CviWorkspaceService.findProjectOwningFile`).
  - Added single-file compilation in `CviDiscreteBuildService` (Ninja engine): forces single `.obj` compilation via `ninja -t clean` + `ninja -j 1` for project sources or `CviNinjaGenerator.buildSingleFileClangCommand()` for ad-hoc `.c` files, applying all project `/D` defines, configuration macros (`x86`/`x64`, `Debug`/`Release`), and include paths while updating the Problems panel cleanly.
- **GitHub Copilot Language Model Tools (`cvi_compile_file`, `cvi_build_project`, `cvi_get_toolchain_info`)**:
  - Declared `contributes.languageModelTools` in `package.json` and registered native tools via `vscode.lm.registerTool` returning structured JSON (`success`, `exitCode`, `output`, `diagnostics` with file/line/column/message) with workspace-relative paths and zero `process.env` / secret exposure.
- **VS Code Task Provider (`cvi`) & Standalone PowerShell CLI (`cvi-build`)**:
  - Added `CviTaskProvider` (`Compile Active File`, `Build Active Project`, `Rebuild Active Project`) with `$gcc` problem matcher.
  - Added pure-Node CLI (`out/cli/cviCli.js` + `bin/cli/cvi-build.cmd`, exposed in VS Code integrated terminals via `environmentVariableCollection`) supporting `cvi-build toolchain`, `cvi-build compile`, and `cvi-build build` (`--project`, `--config`, `--rebuild`, `--json`), backed by extracted pure-Node discovery modules (`cviInstallationDiscovery.ts`, `cviToolchainInfo.ts`).

## [0.0.63] - 2026-12-01

### Improved
- **Concise NI CVI IDE-Style Ninja Build Output (`CviDiscreteBuildService`, `CviBuildStepService`)**:
  - Removed the verbose banner, `[CVI]` progress lines, `[N/M] CC`/`RC`/`COPY` paths, `rc.exe` copyright banners, `ninja: no work to do.`, and raw `FAILED:` command echoes from the primary **`LabWindows/CVI`** output channel, keeping all full raw details inside **`LabWindows/CVI Build Trace`**.
  - Formatted **`LabWindows/CVI`** in the exact hierarchical NI LabWindows/CVI IDE style:
    - `Build Status (<project>.prj - <Config>)`
    - Indented `Custom build actions:`, `Pre-build actions:`, `<file>.c`, `Link <target>`, `"<targetPath>" successfully created.` (including `msvc`/`msvc64` static library sync output), and `Post-build actions:`
    - Preserves all compiler, resource compiler, linker, and build-step errors/warnings indented cleanly beneath each project.
    - Final summary line: `Build complete. <X> succeeded, <Y> up-to-date, <Z> failed`.

## [0.0.62] - 2026-11-30

### Fixed & Improved
- **Accurate Incremental Ninja Dependencies & CVI Custom/Pre/Post Build Action Semantics (`CviNinjaGenerator`, `CviDiscreteBuildService`)**:
  - Replaced unconditional `fs.writeFileSync(...)` writes in `CviNinjaGenerator` (`manifest.xml`, `resources.in.rc`, `CC_options.txt`, `CC_no_dep_options.txt`, `link_options.txt`, `build.ninja`) with `writeFileIfChanged()`, preserving timestamps on unchanged files so up-to-date targets no longer suffer spurious `[RC]`, `[LINK]`, `[COPY]`, or false-positive `Pre-build` triggers.
  - Added implicit Ninja dependency tracking for `CC_options.txt` / `CC_no_dep_options.txt` (`compile_c`), existing custom manifests / icons / `<project>.rc` includes (`compile_rc`), and existing `.lib` / `.obj` project & Function Panel inputs plus `link_options.txt` (`link`).
  - Strictly enforced NI LabWindows/CVI build step rules in `CviDiscreteBuildService`:
    - **Custom build actions**: always run immediately before dependency checking.
    - **Pre-build actions**: run only when `ninja -n -d explain` confirms pending build work (`explain` diagnostics logged to `LabWindows/CVI Build Trace`).
    - **Post-build actions**: run only when Ninja actually built the target (`!isNinjaNoWorkOutput(...)`) and succeeded (never after `ninja: no work to do.`).
  - Skipped redundant `enableDwarfSymbols` passes and `msvc` / `msvc64` static library overwrites on up-to-date projects (preserving library timestamps unless missing or stale), and added built vs. up-to-date summary counts (`Build complete: X succeeded, Y up-to-date, 0 failed.`).

## [0.0.61] - 2026-11-30

### Improved & Cleaned Up
- **Automatic Workspace Sidebar & Output Focus**:
  - Loading a LabWindows/CVI workspace (at startup or when opened/switched) now automatically reveals the **LabWindows/CVI** sidebar (`workbench.view.extension.labwindowsCvi`, showing the workspace source tree) and focuses the primary `"LabWindows/CVI"` Output channel (`output.show(true)`), without re-stealing focus on routine project refreshes.
- **Lazy `"LabWindows/CVI Debug Output"` Reveal**:
  - Removed eager `.show(true)` on debug session start so `"LabWindows/CVI Debug Output"` stays hidden until `DebugPrintf()` / `OutputDebugString()` output is actually emitted in that session.
- **Dead Command Removal & Helper Consolidation**:
  - Removed obsolete/duplicate command registrations and `commandPalette` entries (`labwindowsCvi.buildNinja`, `labwindowsCvi.rebuildNinja`, `labwindowsCvi.cleanNinja`, `labwindowsCvi.editBuildSettings`, `labwindowsCvi.debugProjectInCvi`).
  - Consolidated CVI debug session detection into a single exported `isCviDebugSession()` helper in `src/services/cviDebugSessionState.ts` (fixing a leftover `|| true` check in `CviThreadTrackerService`).
  - Extracted shared `resolveBuildConfigFlags()` helper in `src/model/cviBuildOptionsModel.ts` for consistent `{ isDebug, is64 }` resolution across `CviWorkspaceService`, `CviBuildService`, and `CviDiscreteBuildService`.

## [0.0.60] - 2026-11-30

### Fixed & Improved
- **Definitive `F11` (Step Into) Fix for User Functions & Function Pointers (`dwarfLinePatcher.ts`, `CviGdbDebugService`)**:
  - Added `src/utils/dwarfLinePatcher.ts` (`O(F log L)`) to detect user `DW_TAG_subprogram` functions whose bodies have `.debug_line` entries while their `[low_pc, first_body_pc)` entry prologues are uncovered.
  - Appends DWARF 2 prologue line coverage directly inside each affected CU's `.debug_line` unit and shifts subsequent `DW_AT_stmt_list` offsets in `.debug_info` cleanly via `objcopy --update-section` (works across both 64-bit x64 and 32-bit x86 binaries so GDB `step-mode off` enters direct and function-pointer calls reliably without stopping inside runtime stubs).
  - Added PE section header pre-check to skip redundant `objcopy --rename-section` invocations and an `(mtimeMs, size)` fast-path cache for instant repeat debug launches (`< 1 ms`).
- **Transparent `.cws` $\leftrightarrow$ `.code-workspace` Association**:
  - Added `"activationEvents": ["workspaceContains:**/*.cws", "workspaceContains:**/*.prj"]` plus `labwindowsCvi.workspaceFile` and `labwindowsCvi.autoOpenCodeWorkspace` settings in `package.json`.
  - Companion `<name> (workspace LabWindows).code-workspace` now includes external project folders from `.cws`, `labwindowsCvi.workspaceFile`, `files.encoding`, and `extensions.recommendations` (`drsurfer.labwindows-cvi-tools`, `ms-vscode.cpptools`), while preserving user-defined folders/settings and ignoring `.cws` open-tab/window-layout clutter.
  - Eliminated untitled multi-root `updateWorkspaceFolders` mutations on plain folders and automatically reopens into the saved `.code-workspace`, eliminating *"Do you want to save your workspace configuration as a file?"* prompts on close.

## [0.0.59] - 2026-11-27

### Added & Improved
- **LabWindows/CVI 2019 Multi-Version Support (`CVI_2019_PROFILE`, `1900`)**:
  - Added explicit `CVI_2019_PROFILE` in `cviVersionProfile.ts`, verified against 32-bit/64-bit `Debug` and `Release` builds in `ni/test_2019/`.
  - Omits 2020-only switches/macros (`-cvi-file-encoding=ansi`, `-fcvi-decorate-path-names`, `-fascii-in-identifiers`, `CVI_UTF8`), while preserving CVI 2019-supported flags (`-cvi-no-builtin-functions` in `CC_options.txt`, `-project:<prj>` in `link_options.txt`).
  - Updated `CviNinjaGenerator.getStandardLibraries()` to search both `<root>\bin\msvc[64]` and `ProgramData\National Instruments\<label>\bin\msvc[64]` for `advanlys.lib`, `analysis.lib`, `gpib.lib`, and `nivxi.lib`.
  - Generalized `resolveCviVersionMacro()` to resolve `"1900"` when building standalone CVI 2019 projects without a year-tagged installation path.
- **Unified UIR Blank Template (`blank-cvi2017-2019.uir`)**:
  - Consolidated CVI 2017 and CVI 2019 blank panel templates into `data/templates/blank-cvi2017-2019.uir` (shared `uI23` binary format) alongside `blank-cvi2020.uir` (`uI24`), removing legacy `blank-cvi2012.uir` (`uI21`).
  - Updated `labwindowsCvi.uirTemplateVersion` (`["auto", "cvi2017-2019", "cvi2020"]`) and `resolveUirTemplateVersion()` (maintaining backward compatibility for older configured values).

## [0.0.58] - 2026-11-27

### Fixed & Improved
- **Resource Tracking Auto-Refresh Enabled by Default (`default: true`)**:
  - Restored `labwindowsCvi.resourceTracking.autoRefreshOnBreakpoint` default to `true` in `package.json`, `CviResourceTrackerService`, and test mocks so live allocations refresh automatically after breakpoints and steps.
  - Preserved the 400 ms deferred refresh debounce so editor navigation and yellow breakpoint line highlighting occur synchronously at 0 ms before querying GDB.
  - Added GDB `set scheduler-locking on` protection (restoring the previous scheduler-locking mode in `finally`) inside `_cvi_do_dump_resources` (`data/scripts/cvi_gdb_hooks.py`) to prevent `0xc0000374` multi-threaded heap corruption during live resource dumps.
- **Prevent Build / Clean / Batch Build During Active Debugging**:
  - Added shared `guardBuildWhileDebugging()` enforcement in `CviBuildService` and `CviDiscreteBuildService` across single-project build/rebuild/clean, dependency builds, `batchBuildModal`, `compileFile`, `buildAndRun`, and `chooseBuildAction`.
  - Gated compilation/clean/batch commands in `package.json` menus and Command Palette with `!inDebugMode`, and updated `QuickActionsView` live on debug start/end to display `(Disabled: debugging)` lock indicators.
- **Settings Cleanup**:
  - Removed the obsolete, unused global `labwindowsCvi.numberOfConcurrentCompiles` setting from `package.json`; compiler parallelism (`1..hostCores`) continues to be configured per project/configuration in **Build Options**.

## [0.0.57] - 2026-11-27

### Added & Improved
- **LabWindows/CVI 2017 Multi-Version Support & Profile Fallback Architecture (`cviVersionProfile.ts`)**:
  - Created table-driven `CviVersionProfile` registry supporting **LabWindows/CVI 2017** (`1700`) and **LabWindows/CVI 2020** (`2000`), extensible to additional versions such as CVI 2019.
  - Unrecognized project/workspace versions (anything other than 2017 or 2020) now warn the user once per file/version and automatically fall back to the CVI 2020 baseline profile.
- **IntelliSense `compilerPath` Fix (`CviInstallationService`, `CviCppToolsService`)**:
  - Prioritized `bin/clang/3.3/clang.exe` over legacy `bin/clang/clang-cc.exe` and `bin/clang/2.9/clang.exe`, eliminating the `cpptools` failure when resolving CVI 2017 configurations.
- **`compile.exe` Explicit Debugging Level (`-debuglevel=1|2|3`)**:
  - `CviBuildService.compilerArgumentsForProject()` now inspects the effective build options in the `.cws` workspace and explicitly passes `-debuglevel=3` (Extended), `-debuglevel=2` (Standard), or `-debuglevel=1` (None) to `compile.exe` on non-Release builds, fixing empty Resource Tracking caused by `compile.exe` ignoring `.cws` settings.
- **Ninja Compiler, Linker & Predefined Macro Alignment (CVI 2017 vs CVI 2020)**:
  - Gated 2020-only compiler/linker flags (`-cvi-file-encoding=ansi`, `-fcvi-decorate-path-names`, `-fascii-in-identifiers`, `-cvi-no-builtin-functions`, `-project:<prj>`, and `CVI_UTF8`) on version profile capabilities so CVI 2017 Clang 3.3 builds succeed cleanly.
  - Added `dedupeCompilerOptions()` to eliminate duplicate compiler flags and duplicate `-I` include switches in `CC_options.txt` and `project_includes`.
  - Added `-loadextmod` emission in `link_options.txt` when `Using LoadExternalModule = True`, plus `ProgramData\National Instruments\<label>\bin` include/library resolution (`analysis.lib`, `gpib.lib`, `nivxi.lib`).
  - Verified and aligned CVI 2017 32-bit/64-bit predefined macros (`_CVI_="1700"`, `_LINK_CVI_LVRT_` for `"Real-time only"` runtime support, and identical batch 64-bit macros matching `Debug64/CallCC.bat`).
- **Project/Workspace Preservation (`CviParser`, `CviWorkspaceService`)**:
  - Parsed and exposed `formatVersion` on `CviProject` and `CviWorkspace`, preserved `Version = 1700` without injecting 2020-only keys (`Encoding`) on save, and fixed `%CVIYEAR%` expansion for 2017 projects.

## [0.0.56] - 2026-11-27

### Fixed & Improved
- **Instant Breakpoint Response & Live Breakpoint `Signal 0` Fix (Large Multithreaded Apps)**:
  - Created `CviDebugSessionStateService` (`cviDebugSessionState.ts`) to coordinate DAP lifecycle state and distinguish Windows GDB `Signal 0` interrupts triggered by `setBreakpoints` while running from explicit user-initiated `pause` requests.
  - Live-breakpoint `Signal 0` interrupts no longer halt execution in the main loop (`RunUserInterface`) or steal editor focus: they set `preserveFocusHint: true`, downgrade exception status, suppress downstream trackers, and immediately resume via `continue`.
  - Eliminated multi-second breakpoint UI freezes in large multithreaded applications:
    - Gated `highlightErrorLineFromSession()` strictly on `hasPendingRuntimeError` (zero competing `stackTrace` MI requests on normal breakpoints).
    - Aligned `labwindowsCvi.resourceTracking.autoRefreshOnBreakpoint` default to `false` (matching multithreaded safety guidance) and deferred opt-in refreshes by 400 ms after VS Code finishes Call Stack/source navigation.
    - Added per-parse source file & function-span caching inside `parseResourceDump()` (`cviResourceModel.ts`) eliminating O(N × M) synchronous file re-reads.
    - Optimized `CviThreadTrackerService` single-pass stack inspection (capped & gated on view visibility) and removed duplicate non-internal exit breakpoints when Python hooks (`cvi_gdb_hooks.py`) are active.
    - Optimized `_CviDebugPrintfHook` in `cvi_gdb_hooks.py` to use bounded string reads instead of unconditional 4 KB reads.
- **Auto-Switch to Debug Sidebar on Breakpoint**:
  - Automatically focuses `workbench.view.debug` whenever execution stops on a genuine breakpoint, user pause, or runtime error.

## [0.0.55] - 2026-11-26

### Fixed & Improved
- **Startup Prerequisites Output (`CviPrerequisitesService`)**:
  - Automatic startup check (`checkOnStartup`) now emits only a single concise line (`LabWindows/CVI Tools ok`) when all prerequisites are satisfied, avoiding clutter in the `"LabWindows/CVI"` output channel.
  - When any prerequisite is missing/unverified on startup, the full report is emitted and `"LabWindows/CVI"` output channel is opened automatically.
  - Manual execution via `LabWindows/CVI: Check Prerequisites (Doctor)` continues to emit and show the full report.
- **Orange Debugging Status Bar (`#cc6633`)**:
  - Restored orange (`#cc6633` background, `#ffffff` foreground) status bar during active CVI debug sessions by targeting `statusBar.debuggingBackground` and `statusBar.debuggingForeground` in `workbench.colorCustomizations`—never touching `statusBar.background`, so the non-debugging status bar always remains at the active theme's default color.

## [0.0.54] - 2026-11-24

### Fixed & Improved
- **Standard Debugging Leak Suppression & Dynamic `SetEnableResourceTracking(1)` Activation**:
  - Removed unconditional runtime promotion to Extended debugging (`_SetCurrentDebuggingLevel(3)`) in `cvi_gdb_hooks.py`. The inferior process now strictly adheres to the build option debugging level (`Standard`, `Extended`, `None`).
  - Added silent internal GDB breakpoint on `SetEnableResourceTracking` (`_CviSetEnableResourceTrackingHook`) intercepting parameter on `$rcx` (x64) and `[esp + 4]` (x86) and notifying the extension in real time via DAP stdout event `[CVI_RESOURCE_TRACKING_STATE] <val>`.
  - Added dynamic state tracking in `CviResourceTrackerService` (`isTrackingDynamicallyEnabled`, `wasTrackingEverEnabledInSession`) and evaluation check via `GetEnableResourceTracking()` on pause and refresh.
  - In `Debugging Level: Standard` without `SetEnableResourceTracking(1)`, exit leak analysis is safely bypassed, suppressing all spurious memory leak warning popups and keeping the Resource Tracking tree view in its informative placeholder state.
  - When `SetEnableResourceTracking(1)` is called dynamically in C code during Standard debugging, the Resource Tracking panel unlocks in real time, displays live allocations at breakpoints, and detects/reports genuine exit leaks.
- **Status Bar Color Behavior & Settings Cleanup**:
  - Removed custom `onDidStartDebugSession` / `onDidTerminateDebugSession` listeners in `extension.ts` that were mutating `workbench.colorCustomizations` in `.vscode/settings.json`.
  - Added startup migration in `activate()` to remove lingering `'statusBar.background': '#cc6633'` from workspace settings.
  - VS Code native theme engine now controls the status bar debugging color seamlessly via `statusBar.debuggingBackground` without disk churn, reload flickers, or permanent orange locks.

## [0.0.53] - 2026-11-24

### Added & Improved
- **Compiler Predefined Macros Alignment (Ninja Build Pipeline)**:
  - Audited and categorized LabWindows/CVI compiler predefined macros between autonomous Clang definitions and batch-injected definitions (`CallCC.bat`).
  - Implemented dynamic synthesis of all batch-injected predefined macros in `cviNinjaGenerator.ts`:
    - **Installed CVI Version (`_CVI_`)**: Dynamically calculated from CVI version, label, or PE info (`"2000"` for CVI 2020, `"1900"` for CVI 2019, `"1700"` for CVI 2017, etc.).
    - **Configuration Mode**: Emits `-DNDEBUG="1"` in Release and `-D_CVI_DEBUG_="1"` in Debug.
    - **Target Type**: Emits `-D_CVI_EXE_="1"`, `-D_CVI_DLL_="1"`, or `-D_CVI_LIB_="1"` based on target type (fixing previous default to executable for static libraries).
    - **Console Application**: Emits `-D_CONSOLE="1"` when "Create console application" is enabled for executables.
    - **Architecture & Bitness**: Strictly aligned 32-bit (`_NI_i386_`, `_NI_mswin32_`, `_M_IX86`) vs 64-bit (`_NI_x64_`, `_NI_mswin64_`, `_WIN64`, `WIN64`, `__WIN64__`, `_M_X64`, `_M_AMD64`).
    - **Licensing**: Emits `-D_CVI_FDS_="1"` for Full Development System and `-D_CVI_BASE_="1"` for Base Package.
    - **Run-time Support & Binding**: Dynamic evaluation of `_LINK_CVIRTE_`, `_LINK_INSTRSUP_`, `_LINK_CVI_LVRT_` and `_CVI_RTE_SHARED_`, `_CVI_RTE_SXS_*`.
    - **Profiling & C99**: Dynamic emission of `_CVI_PROFILE_LEVEL_` (`"0"`, `"1"`, `"2"`) and `_CVI_C99_EXTENSIONS_` (`"1"`, `"0"`).
    - **Version Info**: Formatted 4-part numeric version strings for `_TARGET_FILE_VERSION_` and `_TARGET_PRODUCT_VERSION_` (stripping increment symbols).
    - **Configuration Name**: Clean CVI configuration name for `_CVI_CONFIGURATION_NAME_`.
    - **Encoding**: Emits `-DCVI_UTF8="1"` when UTF-8 encoding is enabled.

## [0.0.52] - 2026-11-23

### Fixed & Improved
- **Resource Tracking - Stale Breakpoint Leak False Positives**:
  - Segregated live diagnostic dumps (`cvi_res_dump_live.txt`) from final process exit leak dumps (`cvi_res_dump_exit.txt`).
  - Added deterministic clearing of live breakpoint dumps on execution resume (`continue`, `step`, `next`, `restart`).
  - Prevented process exit leak analysis from ever falling back to mid-session breakpoint dumps: `finalizeSession()` checks exclusively for `cvi_res_dump_exit.txt`, reporting clean exit (0 leaks) when no exit dump was produced.
  - Intercepted all `main` return addresses and standard termination functions (`ExitProcess`, `exit`, `_exit`, `quick_exit`, `CloseCVIRTE`, `_CloseCVIRTE`, CRT variants) via internal silent exit breakpoints in `cvi_gdb_hooks.py` (`cvi_install_exit_trap`) and launcher fallback scripts.
- **Resource Tracking - Call Stack Standardization & Stub Filtering**:
  - Filtered out compiler internal stubs and runtime wrappers (`stoppoint.c`, `rte_smarttypes.c`, `cvirte.dll`, `__cvi_*`, `_CVI_*`, `_UP_*`, `ReportUPError`, `CVIAssert`, `_LocalsRuntimeCheck`) from user-visible call stacks.
  - Standardized call stack frame strings to `<function_name> at <file_path>:<line_number>`.
  - Implemented multi-file allocation disambiguation (`resolveSourceFileAndFunction`, `buildSourceFunctionMap`, `findEnclosingFunctionName`) matching C allocation expressions across project translation units instead of falling back to unrelated active editors.
  - Enhanced `CviStackFrameNode` tree item to support spaces in file paths and provide direct click navigation (`labwindowsCvi.openResourceLocation`) to the offending source line.

## [0.0.51] - 2026-11-23

### Refactored & Improved
- **Code Efficiency & Modular Decomposition of `cviParser.ts`**:
  - Decomposed the 2,817-line monolithic project parser into dedicated, single-responsibility domain submodules under `src/model/`:
    - `cviIniUtils.ts`: Low-level INI file I/O, atomic temporary file replacement, backup rotation, long value chunking/reconstruction, and workspace section creation templates.
    - `cviTargetSettings.ts`: Target settings, version info macros expansion, code signing models, and native parsing/persistence.
    - `cviBuildOptionsModel.ts`: Compiler build options, warning catalog mappings, and custom build configuration management.
    - `cviLibrarySync.ts`: Deterministic static library (`.lib`) synchronization, `_debug.lib` auto-toggling, and `/msvc/` $\leftrightarrow$ `/msvc64/` bitness path conversion.
    - `cviFolderManager.ts`: Virtual folder hierarchy manipulation, file ordering, resequencing, and exclusion control.
    - `cviParser.ts`: Streamlined orchestrator facade retaining 100% backward-compatible public APIs, reducing file size to ~520 lines.
- **Decomposition of `cviBuildService.ts`**:
  - Extracted `cviBuildDiagnostics.ts`: Centralized diagnostic parsing, severity normalization, compiler/linker regex matching, concise formatting, and location resolution.
  - Extracted `cviDebugLauncherService.ts`: Encapsulated VS Code native debug session configuration and GDB trap script generation.
- **Elimination of Embedded Python Scripts**:
  - Extracted 110+ lines of inline Python debugger scripting into a dedicated static file (`data/scripts/cvi_gdb_hooks.py`).
  - Streamlined GDB trap generation (`cvi_gdb_exit_trap.gdb`) to directly source the static Python hooks script, improving execution performance and eliminating string interpolation escaping overhead.
- **Documentation Consolidation (`PROJECT_ROADBOOK.md`)**:
  - Merged and unified `PROJECT_HANDOVER.md` and `antigravity/PROJECT_STATUS.md` into a single, self-contained single source of truth (`PROJECT_ROADBOOK.md`) at the repository root.
  - Preserved original handover and status files for archival fidelity.
  - Purged obsolete 32-bit WinGet dependency management items (resolved via bundled toolchain in `bin/toolchain/`).
  - Added forward-looking engineering hypotheses (AST project model & incremental flushing, PCH caching, native UIR visual preview, and `.cds` distribution packaging).

## [0.0.50] - 2026-11-20

### Added & Improved
- **Build Output Logging Refactor**:
  - **Legacy Build (`compile.exe`)**:
    - Primary `"LabWindows/CVI"` output channel now matches the concise NI LabWindows/CVI IDE format:
      - Emits a single header line: `Build Status (<projectName>.prj, <configuration>)` (e.g., `Build Status (Test.prj, Debug x86)`).
      - Directly outputs the final status line (`Success` / `Failure`) if no compilation errors/warnings occur.
      - Emits concise compiler error/warning diagnostic lines between header and final status only when diagnostics are present.
      - Strips all intermediate logging noise from the primary channel: banners, mode, timestamp, log detail, `BUILD ORDER`, `PROJECT / TOOLCHAIN` key-value pairs, clean notes, and raw outputs.
    - Full diagnostic breakdown, environment context, banners, raw tool stdout/stderr, and retained CVI log paths are routed strictly to `"LabWindows/CVI Build Trace"`.
  - **Ninja / Clang Build**:
    - Retains full compiler and linker diagnostic output (Clang messages, warnings, errors, and Ninja progress lines `[x/y] ...`) in the primary build output so build errors remain immediately visible.
    - Routes low-level execution trace logs and DWARF symbol injection notices strictly to `"LabWindows/CVI Build Trace"`.
  - **Trace Channel Separation for Diagnostics & Debug Services**:
    - Redirected all `[GDB Debug]` DWARF and runtime unwinding FDE patching logs from `CviGdbDebugService` exclusively to `"LabWindows/CVI Build Trace"`.
    - Redirected all `[CVI Resources]` snapshots, allocation counts, memory dump, and leak analysis logs from `CviResourceTrackerService` exclusively to `"LabWindows/CVI Build Trace"`.
- **"Run and Debug" Sidebar Clean-Up**:
  - Eliminated duplicated "Run" and "Run and Debug" sections and buttons caused by overlapping `viewsWelcome` contributions.
  - Removed default placeholder texts (such as `"To customize Run and Debug create a launch.json file"`).
  - Configured a single **Debug** button in the top Run card of the Run & Debug view container.
  - Bound the Debug button enablement and debug configuration provider dynamically to the active configuration:
    - Enabled only in **Debug** configurations (`debug`, `debug64`).
    - Programmatically disabled in **Release** configurations (`release`, `release64`), returning empty dynamic configurations and preventing debug session launch with an informative notification.

## [0.0.49] - 2026-11-20

### Added & Improved
- **Dark Theme Disabled Contrast Enhancement**:
  - Implemented high-contrast CSS styling for `:disabled` and `[disabled]` form controls (selects, inputs, textareas, buttons) and their labels (`opacity: 0.35`, background `rgba(0,0,0,0.45)`, text color `rgba(255,255,255,0.28)`) across the Build Options, Build Settings, and Home panels, ensuring disabled elements stand out clearly in dark themes.
- **UI Label Cleanup**:
  - Renamed "Compiler Warnings (Clang 3.3 Engine)" to "Compiler Warnings" in the Build Options panel.
- **Debugging Level Options & Exact Flag Mapping**:
  - Standardized the three debugging levels: "No run-time checking" (`None`), "Standard" (`Standard`), and "Extended" (`Extended`).
  - Added UI constraint: when "No run-time checking" is selected, the checkbox "Detect uninitialized local variables at run time" is automatically disabled and unchecked.
  - Aligned discrete Ninja compiler and linker flags:
    - `No run-time checking`: Clang `-cvi-debugging=nortc` | CVILINK `-debug:1`
    - `Standard`: Clang `-cvi-debugging=standard` | CVILINK `-debug:2`
    - `Extended`: Clang `-cvi-debugging=extended` | CVILINK `-debug:3`
- **Resource Tracking Sidebar & Stop (Shift+F5) Leak Suppression**:
  - The Resource Tracking view is now always present in the Run & Debug view container. When the active configuration is not compiled with Extended debugging, it displays:
    `Enable resource tracking by selecting the 'Extended' debugging level or by calling SetEnableResourceTracking if you select the 'Standard' debugging level.`
  - When debugging in Extended mode and the user manually aborts execution using Stop (`Shift+F5`), the false-positive memory leak warning popup is suppressed.
- **Run and Debug Sidebar Cleanup & Enablement**:
  - Cleaned up the Run section in the Run & Debug view container to display only the "Run and Debug" button, removing default placeholder descriptions (e.g. "To customize Run and Debug create a launch.json file").
  - Bound button enablement strictly to Debug configurations (`labwindowsCvi.isDebugConfig`), disabling the action in Release configurations.
- **Status Bar Amber/Orange Color During Debug**:
  - Restored standard VS Code visual behavior: the status bar dynamically assumes amber/orange (`statusBar.debuggingBackground`, `#cc6633`) and white foreground during debugging sessions, cleanly reverting upon termination.
- **Batch Build Clean Action**:
  - Added the "Clean" action to Batch Build alongside Build and Rebuild, allowing sequential cleaning across all selected standard and custom build configurations.
- **Extended Clean Command via `.vscode/cvi-clean.json`**:
  - Clean command always removes `.build` directories and optionally reads `.vscode/cvi-clean.json` (`cleanPaths: string[]`), removing specified files, directories, and glob patterns (`bin/`, `temp/`, `*.bak`, `src/generated/*.c`). Missing files and folders are silently ignored.
- **Hide Native "Select and Start Debug Configuration" from Status Bar**:
  - Set `debug.showInStatusBar: "never"` in workspace configuration to eliminate redundant native debug picker icons from the status bar.

## [0.0.48] - 2026-11-19

### Fixed & Improved
- **Resource Tracking 512 B Dynamic Memory Artifact Elimination**:
  - Replaced CRT heap allocation (`malloc`) in the GDB resource dump trap (`_CviDumpResourcesCmd`) with Windows `VirtualAlloc(0, 512, 0x3000, 4)`. Because `VirtualAlloc` reserves operating system virtual pages directly outside the C run-time heap, `cvirte.dll` does not hook or track this memory buffer. This eliminates the persistent `(1 · 512 B)` dynamic memory leak from appearing during execution and at program exit.
- **Build Options Panel Redesign & Cosmetics**:
  - Horizontally split the right section of the CVI Build Options webview into two clean cards:
    1. Upper card: **"Debugging options"** containing "Debugging level" and "Detect uninitialized local variables at run time".
    2. Lower card: **"C language options"** containing "Language Extensions" (C99, OpenMP) and "Precompiled Header" (precompiled file and file picker).
  - Removed obsolete compiler strictness checkboxes from the GUI: "Require function prototypes", "Require return values for non-void functions", and "Uninitialized locals check (compiler)". (These are unconditionally handled internally by the modern Clang compiler engine).
  - Enforced configuration-dependent states and default values:
    - In **Release** configurations: "Debugging level" is disabled and displays `None`; "Detect uninitialized local variables at run time" is disabled and unchecked; "Profiling" is disabled and displays `Disabled`; "Optimization level" is enabled.
    - In **Debug** configurations: "Optimization level" is disabled and displays `No optimizations (level 0)`; "Profiling" is enabled; "Debugging level" is enabled; "Detect uninitialized local variables at run time" is enabled.
- **Ninja Toolchain Switches Alignment**:
  - Connected project `CviBuildOptions` directly to discrete Ninja generation in `CviNinjaGenerator`:
    - Optimization level: emits `-O1`, `-O2`, `-Os`, or `-O0` in Release mode; `-O0` in Debug mode.
    - Profiling: emits `-profiling=func` when "Function Profiling" is selected in Debug mode.
    - Debugging level: emits `-cvi-debugging=standard`, `-cvi-debugging=extended`, or omits when `None` / Release.
    - Runtime uninitialized checking: emits `-Wuninitialized-runtime` when enabled in Debug.
    - OpenMP: emits `-cvi-omp` when enabled.
    - Precompiled include: emits `-include "..."` when configured.
    - Linker flags (`cvilink.exe`): emits `-base`, `-stackreserve`, `-stackcommit`, `-debug:2`, `-project`, and `...ForDebugging` entry points according to configuration and debugging level.
- **Gated Resource Tracking View Visibility**:
  - The "Resource Tracking" view in the Run & Debug view container is now conditionally displayed only when:
    1. An active LabWindows/CVI "Full Development System" license is detected (checked in `%ProgramData%\National Instruments\License Manager\Licenses\CVI_FDS_PKG_*.lc`).
    2. The active project configuration is set to "Extended" debugging level.
  - Automatically dynamically refreshed on workspace changes, project switches, and build options updates.

### Fixed & Improved
- **Robust Spurious Memory Allocation Fix in Resource Tracking**:
  - Implemented GDB Python command `cvi_dump_resources` in `cvi_gdb_exit_trap.gdb` using a single persistent buffer allocated in the inferior once. Subsequent resource dump invocations during single-stepping copy the path via `write_memory` rather than allocating a new string literal buffer on every step.
  - Upgraded `parseResourceDump` in `cviResourceModel.ts` to structurally identify internal GDB infcall artifacts via `hasNoUserOrigin` (`!lineNumber`, `!variableName`, and zero user callstack frames) coupled with a dynamic size envelope matching the dump path length ($\pm 64$ bytes) and known sentinels (`51`, `65`, `512`). This ensures 100% robustness against variations in compiler alignment (8, 16, 32-bit), redzones, or temp path lengths while strictly preserving genuine user memory allocations.
- **Variables View `_UP_@` Variable Filtering**:
  - Intercepted DAP `variables` response in `CviDebugOutputService` (`DebugAdapterTracker`) to filter out compiler-internal CVI Runtime Checking / User Protection symbols (`_UP_@...`) and failed `-var-create: unable to create variable object` artifacts. The Locals / Variables panel now displays only genuine user variables.
- **Output Channel Renaming**:
  - Renamed `"LabWindows/CVI - Build Trace"` to `"LabWindows/CVI Build Trace"` across all services, extension activation, webviews, and configuration settings.

## [0.0.46] - 2026-11-19

### Added & Improved
- **Bundled Native Toolchain (`bin/toolchain`)**:
  - Embedded `ninja.exe` (v1.13.2), `objcopy.exe` (v2.47), and `gdb.exe` (v18.1 with Python 3.9 runtime support and standard libraries) directly inside the extension under `bin/toolchain/`.
  - Priority 0 resolution: `CviGdbDebugService` and `CviPrerequisitesService` now automatically discover and use bundled tools immediately, eliminating external prerequisite installation overhead and zeroing external dependencies.
  - Full 32-bit (WoW64) and 64-bit CVI target debugging support out-of-the-box on 64-bit Windows hosts.
  - Automatically supplies `--data-directory` pointing to bundled `share/gdb` during GDB launch configurations and headless return-address disassembly.
- **Microsoft C/C++ Profile Synchronization & Auto-Install**:
  - Added `ensureCpptoolsInCurrentProfile()` to automatically detect, install, or link `ms-vscode.cpptools` in the active VS Code profile (including the dedicated `LabWindows` profile).
  - Handles multi-profile extension synchronization gracefully without user prompt fatigue or duplicate download conflicts.
  - Also recognizes `ms-vscode.cpptools-extension-pack` as a valid provider of C/C++ debugging and IntelliSense capabilities.
- **Updated `install.bat` Deployment Script**:
  - Added automated pre-installation of `ms-vscode.cpptools` in profile `LabWindows` via `call code --install-extension ms-vscode.cpptools --profile "LabWindows"` prior to extension VSIX installation.


### Changed & Improved
- **Prerequisites Architecture Restructuring & Deduplication**:
  - Centralized Windows system binary discovery and WinGet package execution into `src/utils/win32Utils.ts` (`findExecutableOnPath`, `findExecutableInWinGetPackages`, `executeWinGetCommand`, `downloadAndExtractZipNative`).
  - Eliminated duplicated `where.exe` searches and WinGet directory scanning across `CviPrerequisitesService` and `CviGdbDebugService`.
  - Replaced shell-based `where.exe` invocation (`execSync`) with safe, non-shell `spawnSync` with `windowsHide: true`.
- **Decoupled Ninja as Optional Performance Accelerator**:
  - `ninja.exe` is now explicitly classified as an optional discrete build accelerator rather than a blocking prerequisite.
  - When Ninja is absent, `CviPrerequisitesService` reports `coreReady: true` (as the official `Compile.exe` legacy driver is fully operational) and provides gentle, non-blocking informative prompts instead of error dialogs.
  - Interactive prerequisite checks no longer halt early on missing Ninja, allowing complete evaluation of GDB, C/C++ extension, and SDK tools.
- **Complete Elimination of PowerShell Invocations**:
  - Removed all `powershell.exe` command executions.
  - Replaced PowerShell-based zip archive extraction in Ninja fallback downloader with native Node.js `fetch` and Windows built-in `tar.exe` (`bsdtar`).
- **Windows Path Audit & Normalization**:
  - Enforced strict `path.win32` normalization across `cviPrerequisitesService.ts`, `cviGdbDebugService.ts`, and `cviInstallationService.ts`, ensuring uniform backslash (`\`) separators on Windows.

## [0.0.44] - 2026-11-18

### Fixed & Improved
- **Automatic `.lib` Inclusion/Exclusion Management (Debug vs Release)**:
  - Fixed dormant library management: enabled `labwindowsCvi.autoDebugLibraries: true` by default and made it pervasive across Ninja, Compile.exe, project load, mode switching, and batch build.
  - Automatically includes candidate `_debug.lib` files (`Exclude = False`) and excludes release counterparts (`Exclude = True`) in Debug configurations (`debug`, `debug64`, or custom configs with `isRelease: false`).
  - Automatically includes release `.lib` files (`Exclude = False`) and excludes `_debug.lib` files (`Exclude = True`) in Release configurations (`release`, `release64`, or custom configs with `isRelease: true`).
  - Preserves unpaired third-party and SDK libraries without accidental exclusion.
- **Automatic 32-bit vs 64-bit Library Path Conversion (`/msvc/` $\leftrightarrow$ `/msvc64/`)**:
  - Automatically converts `/msvc/` or `\msvc\` to `/msvc64/` or `\msvc64\` in `Path Rel Path` and `Path` for 64-bit builds, and vice-versa for 32-bit builds.
  - Automatically executed on project load, build mode switch, before each batch build step (restored to original mode on batch completion), and before each build run.
- **TreeView Library Bitness Annotation**:
  - Implemented binary COFF machine inspection (`!<arch>\n` AR archive headers for AMD64 `0x8664` vs i386 `0x014c`) and path heuristics (`msvc64`, `x64` vs `msvc`, `x86`).
  - Appends `(32 bit)` or `(64 bit)` to library items in the project tree view (e.g. `libDev_debug.lib (32 bit)`), matching the native LabWindows/CVI IDE.
  - Triggers instant tree view refresh on inclusion/exclusion or path bitness changes.
- **Build Output Line Spacing Normalization**:
  - Implemented `normalizeOutputText` to strip abnormal `\r\r\n` and double carriage return sequences emitted by Windows/Linux console tools and batch script redirection.
  - Applied normalization to `CviBuildStepService` `.out` file polling, `CviDiscreteBuildService` (Ninja stdout/stderr), and `CviBuildService` (Compile.exe stdout/stderr).

## [0.0.43] - 2026-11-18

### Fixed & Improved
- **Header Resolution for Custom Build Step Outputs in Ninja**:
  - Automatically maps all project header and source files (including `.hh`, `.hpp`, `.inc`, `.inl`, `.h`, `.c`) with `-force-include-file "<basename>";"<absolutePath>"` in `CC_no_dep_options.txt`, regardless of whether `.prj` classifies them with `File Type = "Unknown"` or `"Include"`.
  - Automatically adds all project subdirectories containing project files (e.g. `UIconv/`, `ACB/`, `AIDA/`, etc.) to `-I` include search directories in `CC_options.txt`, resolving header files generated by custom makefiles (e.g. `big_panel.hh`, `acb_panel.hh`).
- **Build Steps Runner and Batch Script Hardening (`CviBuildStepService`)**:
  - Enhanced runner `BuildStep.bat` to redirect both `stdout` and `stderr` (`@call %1.bat > %1.out 2>&1`) and preserve exit code via `@exit /b %errorlevel%`.
  - Added environment and directory stack restoration (`@endlocal` and `@popd`) before `@exit /b` in per-step batch files.
  - Implemented an asynchronous retry drain on process close to prevent Windows file locking issues from dropping build step output.
- **Strict Post-Build Actions Integrity**:
  - Verified and preserved strict conditionality: `postBuildActions` execute only when compilation and linking complete successfully (`runResult.success === true`), cleanly aborting if any build step or compilation error occurs.

## [0.0.42] - 2026-11-18

### Fixed & Improved
- **Clean `.build` Directory Structure**:
  - Eliminated the intermediate project-name subfolder inside the `.build` directory.
  - Configuration output folders (such as `Debug`, `Release`, `Debug64`, `Release64`) are now placed directly inside `.build/` (e.g., `.build/Debug/`, `.build/Release/`).
- **Static Library (`.lib`) Protection & Corruption Prevention**:
  - Replaced PowerShell `Copy-Item` in `build.ninja` with atomic native Win32 binary copy (`cmd.exe /d /c copy /y /b "$in" "$out" > nul`).
  - Removed duplicate `pre_build_step` and `post_build_step` execution from `build.ninja` to eliminate race conditions and conflicting concurrent access to generated artifacts.
  - Implemented `ensureLibraryFlushedAndValid` with an exponential backoff retry loop for antivirus/OS locks, `fs.fsyncSync` buffer commitment, and COFF archive magic header verification (`!<arch>\n`).
- **Deterministic Static Library Synchronization to Project Root and `msvc` / `msvc64`**:
  - Automatically synchronizes validated static libraries to `msvc/` (32-bit builds) and `msvc64/` (64-bit builds) strictly prior to post-build action execution.
  - Normalizes 64-bit library filenames in `msvc64/` by stripping auxiliary `64` markers (e.g. `libDev64_debug.lib` -> `libDev_debug.lib`), and cleans up any leftover malformed files with auxiliary markers.
  - Rebuild clean sequence now removes previous artifacts from both the project root and `msvc`/`msvc64`.

## [0.0.41] - 2026-11-18

### Fixed & Improved
- **Project Filename Extension Normalization (`CVIPROJNAME`)**:
  - Normalized the `CVIPROJNAME` macro in both process environment contexts and Build Step batch files (`@set CVIPROJNAME=...`) to always include the complete `.prj` extension (e.g. `MegaLib.prj` instead of `MegaLib`).
- **Streamlined "Build Output" (Ninja)**:
  - Removed verbose diagnostic lines ("Ninja Executable" and "Parallelism") from the primary "Build Output" channel.
  - Relocated these diagnostics to the dedicated "LabWindows/CVI - Build Trace" channel, keeping the primary "Build Output" clear and focused on essential build steps, project build order, progress, and errors.
- **Graceful Build Cancellation Handling**:
  - Implemented clean interception and cancellation when the user clicks "Cancel build" or aborts via the progress notification token.
  - Added cancellation tracking and child process tree termination (`taskkill /T /F`) across both Ninja discrete builds and Compile.exe legacy builds, as well as `CviBuildStepService` batch execution.
  - Suppressed exit-code exceptions, pipe errors, and noisy diagnostics from forcibly interrupted compiler/Ninja child processes.
  - Outputs exclusively `Build cancelled.` in the "Build Output" window upon cancellation with a clean information message, suppressing false "BUILD FAILED" banners.

## [0.0.40] - 2026-11-18

### Fixed & Improved
- **Compiler Defines Injection into Ninja Build Pipeline**:
  - Propagated user-configured "Compiler Defines" from the active build configuration into the discrete build system.
  - Implemented `parseUserDefines` and `formatDefineFlag` in `src/services/cviNinjaGenerator.ts` to tokenize definitions (handling `/D` and `-D` prefixes, key-value pairs e.g. `MY_DEF=1`, and quoted values containing spaces).
  - Injected user macro definitions into the `$cvi_defines` variable in `build.ninja` alongside the predefined CVI environment macros.
  - Connected `itemBuildOptions.compilerDefines` in `src/services/cviDiscreteBuildService.ts` to pass configuration-specific preprocessor macros to `CviNinjaGenerator.generate()`.

## [0.0.39] - 2026-11-18

### Added & Improved
- **Project Include Paths Extraction & Propagation**:
  - Parsed `[Include Paths]` section in `src/model/cviParser.ts` for CVI project (`.prj`) files.
  - Automatically resolves relative paths from `%CVIPROJDIR%` (`path.resolve`) and absolute paths via `fromCviPath`.
  - Injected custom include paths into `build.ninja` (`project_includes = -I"..."`) and passed them to `compile_c` rule.
  - Injected custom include paths into `CC_options.txt` and propagated them to VS Code C/C++ IntelliSense provider (`cviCppToolsService.ts`).
- **`CVIBUILDENGINE` Environment Variable**:
  - Added `CVIBUILDENGINE` environment variable indicating the active compilation engine:
    - `NINJA`: when built using Ninja discrete build system.
    - `LEGACY`: when built using Compile.exe.
  - Injected `CVIBUILDENGINE` into `@set` headers of generated step batch scripts and into process environment blocks of compilation processes.
- **Rebuild Execution Pipeline Sequence Fix**:
  - Restructured Rebuild lifecycle so that Clean (removal of `.build` intermediate directory and target artifact) executes strictly **before** any Build Steps.
  - Conforming lifecycle: `Clean` $\rightarrow$ `Custom build actions` $\rightarrow$ `Dependency check & Pre-build actions` $\rightarrow$ `Compilation & Link` $\rightarrow$ `Post-build actions`.
- **Native Build Steps Runner (`BuildStep.bat`)**:
  - Implemented per-step script generation (`customBuild.bat`, `preBuild.bat`, `postBuild.bat`) with `@set` variables, `@pushd "%CVIPROJDIR%"`, `@setlocal`, error tracking on `%_some_build_step_failed%`, and errorlevel return.
  - Implemented runner script `BuildStep.bat` redirecting to `%1.out` with errorlevel validation.
  - Real-time streaming from `%1.out` to VS Code Build Output channel.

## [0.0.38] - 2026-11-18

### Architecture Refactoring & Improvements
- **Build Steps Environment Variable Injection**:
  - Eliminated preliminary string regex replacement (`expandCviMacros`) on build action commands.
  - Generated batch files (`.bat`) now preserve exact verbatim command lines as specified in `.prj` and user settings.
  - Injected all 16 CVI variables (`CVIDIR`, `CVIPROJDIR`, `CVIPROJNAME`, `CVIPROJPATH`, `CVITARGETDIR`, `CVITARGETNAME`, `CVITARGETPATH`, `CVIBUILDCONFIG`, `CVIVXIPNPDIR`, `CVIIVIDIR`, `CVIWINDIR`, `CVISYSDIR`, `CVIPUBDOCSDIR`, `CVISHAREDDIR`, `CVITARGETFILEVER`, `CVITARGETPRODVER`) directly into the child process environment (`env` option of `child_process.spawn`).
  - Native command-interpreter expansion: `cmd.exe` naturally expands `%CVI...%` variables, guaranteeing full support for nested batch scripts, sub-processes, and child executables.
  - Removed all dead regex replacement code.

## [0.0.37] - 2026-11-18

### Fixed & Improved
- **Build Steps (.prj Parsing & Scope Management)**:
  - Corrected `.prj` parser for Custom, Pre-Build, and Post-Build actions: properly unescapes CVI string escaping (`\\` -> `\` and `\"` -> `"`) and preserves exact formatting and multi-line (`Line0001`, `Line0002`) serialization.
  - Fixed `applyProjectSettings` in `BuildSettingsPanel`: settings and build actions now save strictly to the selected configuration scope (e.g. `Debug64`, `Release64`, or custom configs) rather than defaulting to 32-bit `debug`.
  - Preserved active page/tab in `BuildSettingsPanel` across configuration scope changes, preventing unwanted jumping back to the "Overview" page.
  - Updated `quickActionsView.ts` to compute action counts based on the active build configuration.
- **Build Steps Lifecycle Engine & Batch File Execution**:
  - Implemented full execution pipeline for Custom, Pre-Build, and Post-Build actions conforming to official LabWindows/CVI specifications for both **Ninja** and **Compile.exe**:
    - **Custom build actions**: execute immediately before dependency checking begins.
    - **Pre-build actions**: execute after dependency checking and before compilation starts, strictly only if the target requires rebuilding (`rebuild` flag or `ninja -n` dry-run indicates pending work).
    - **Post-build actions**: execute upon build completion, strictly only if compilation and link succeeded.
  - Implemented `CviBuildStepService`: generates temporary batch scripts (`build_step_<type>.bat`), resets initial working directory to `%CVIPROJDIR%` before each step, streams stdout/stderr in real time to the "Build Output" channel, and halts on error.
- **Comprehensive CVI Special Variables Macro Expansion**:
  - Implemented `CviMacroService` with complete case-insensitive resolution of all 16 mandatory CVI special variables:
    `%CVIDIR%`, `%CVIPROJDIR%`, `%CVIPROJNAME%`, `%CVIPROJPATH%`, `%CVITARGETDIR%`, `%CVITARGETNAME%`, `%CVITARGETPATH%`, `%CVIBUILDCONFIG%`, `%CVIVXIPNPDIR%`, `%CVIIVIDIR%`, `%CVIWINDIR%`, `%CVISYSDIR%`, `%CVIPUBDOCSDIR%`, `%CVISHAREDDIR%`, `%CVITARGETFILEVER%`, and `%CVITARGETPRODVER%`.
  - Added length-descending macro matching to avoid prefix collisions, and safeguarded non-CVI command-line environment variables.
- **UI Uniformity (English Only)**:
  - Translated all remaining Italian residues in the "Build Process" section to technical English (`Compile.exe (Legacy Method)`, concurrency limit descriptions).
  - Verified 100% technical English across all webviews, dialogs, and output logs.

## [0.0.36] - 2026-11-18

### Fixed & Improved
- **Function Panel (`.fp`) Instrument Driver Resolution in Ninja Discrete Build**:
  - Implemented automatic resolution of `.fp` dependencies: resolves precompiled binaries (`.obj` and `.lib` in `msvc`/`msvc64` or alongside the `.fp`), local C source files (`.c`), and include directories.
  - Added recursive dependency scanning of embedded `.fp` references in binary files (e.g. `toolbar.fp` recursively resolving `cktoolbr.fp`, `inifile.fp`, and `toolbox.fp`), matching official NI CVI `Compile.exe` behavior.
  - Eliminated `unresolved external symbol` / "Undefined symbol" linker errors when using Instrument Drivers with Ninja.
  - Added compile edges in `build.ninja` and input object flags in `link_options.txt` for custom drivers implemented via local `.c` files.
- **Ninja Explicit Concurrency & Parallelism (`-j <N>`)**:
  - Discrete build engine now explicitly passes the `-j <N>` flag to `ninja` based on the validated `"Number of concurrent compiles"` setting.
  - Detailed diagnostic reporting in the build output channel displaying active `-j` threads and detected host logical CPU cores.
- **Build Options Redesign: "Build Process" Section**:
  - Renamed the section card from "Build Process & Multi-Threading" to **"Build Process"**.
  - Positioned a clean radio selector to switch build engines directly from Build Options (`Ninja` vs `Compile.exe (metodo legacy)`), automatically synchronized with the global `labwindowsCvi.buildEngine` configuration.
  - Redesigned the "Number of concurrent compiles" input with a default value equal to the host logical CPU cores (`os.cpus().length`).
  - Enforced strict validation and client/server clamping to `[1, maxCores]`, strictly excluding zero (`0`) and only permitting concurrency reduction.

## [0.0.35] - 2026-11-18

### Added & Improved
- **TreeView Actions Reorganization (3-Level Structured Hierarchy)**:
  - Streamlined TreeView Actions by removing the redundant top-level workspace summary node.
  - Organized actions into two primary categories: **Build** and **Run**.
  - **Build category**: Includes `Configuration` (renamed from `Build mode`), `Target type`, `Build options...`, `Target Settings...`, `Build` (with dependency graph), `Rebuild` (with dependency graph), `Clean` (with dependency graph), collapsible `Project only` sub-menu (automatically disabled when the workspace has only one project, featuring `Build Project`, `Rebuild Project`, and `Clean Project`), `Cancel build`, `Batch build`, `Build Steps`, and `Project Dependencies`.
  - **Run category**: Features dynamic target debugging `Debug <projectName>`, `Command line`, `Working directory`, and `Environment`.
  - Added build process cancellation support (`Cancel build`) terminating the active `compile.exe` or `ninja.exe` process tree cleanly on Windows.
- **Natural Case-Insensitive File Ordering**:
  - Implemented case-insensitive natural alphabetical ordering (`localeCompare(..., undefined, { sensitivity: 'base', numeric: true })`) for files at project root and inside all subfolders.
  - Preserved custom user-defined drag-and-drop ordering for logical folders.
- **Native VS Code Recents Integration & HomePage Redesign**:
  - Removed custom "Recent workspaces" and "Recent projects" panels from HomePage in favor of native VS Code workspace management.
  - Registered LabWindows workspaces with the label `<name> (workspace LabWindows)` in native VS Code Recents (`File > Open Recent`).
  - Redesigned the "LabWindows/CVI installation & build engine" section with full responsive styling, clear installation path presentation, and two dedicated radio buttons: `Compile.Exe (legacy method)` and `Ninja build`.
  - Deprecated "Prerequisite Check" tree node from Actions view (retained on HomePage and Command Palette).
- **Code Hygiene & Pre-Release Cleanup**:
  - Cleaned up obsolete imports, dead code, orphan event listeners, and aligned command contributions in `package.json`.

## [0.0.34] - 2026-11-17

### Fixed & Improved
- **LabWindows/CVI IDE Tree Synchronization for Moved and Added Files**:
  - Resolved synchronization issue where files moved via drag-and-drop or context actions inside VS Code remained at the root level when reopening the project in the native LabWindows/CVI IDE.
  - Native CVI requires each `[File xxxx]` section to maintain a numeric `Folder Id = <n>` referencing the matching entry in `[Folders]`.
  - Added centralized handling to set `Folder Id = <n>` on file addition (`addFilesToProject`), move (`moveFilesToFolderInProject`), and reordering (`moveFileBefore`).
  - Added full support for nested logical folder hierarchies (e.g. `Include Files/Config`) with compliant generation of `Folder <id>`, `FolderEx <id>` (basename), and `FolderEx <id> Parent = <parent_id>` in `[Folders]`.
  - Properly removes `Folder Id` and sets `Folder = "Not In A Folder"` when files are moved back to project root, matching native CVI specifications.
  - Automatically updates `Folder Id` references when folders are reordered or removed via `rewriteFoldersSection`.

## [0.0.33] - 2026-11-17

### Added & Improved
- **Batch Build with Ninja Engine Support**:
  - `Batch Build...` now strictly honors the active `labwindowsCvi.buildEngine` setting (`ninja` vs `compileDriver`).
  - When Ninja is selected, each configuration in the batch is sequentially generated and compiled with discrete Ninja builds without requiring `Compile.exe`.
  - Progress reporting and output channels now clearly display `(NINJA)` or `(COMPILE.EXE)` during batch operations.
- **Static Library (`.lib`) Discrete Ninja Builds**:
  - Implemented tailored response files for `Static Library` targets: automatically omits Windows RC compilation and manifest embedding (unsupported in static libs).
  - Emits minimal, clean `cvilink` command line (`-nologo`, `-out:`, `-arch:`, `-in:<obj>`), preventing linker warnings or errors.
- **Dynamic Link Library (`.dll`) Discrete Ninja Builds**:
  - Configures official CVI entry points for DLL targets (`_CVIDllMainStartupCodeForDebugging@12` / `_CVIDllMainStartupCode@12` for 32-bit; `CVIDllMainStartupCodeForDebugging` / `CVIDllMainStartupCode` for 64-bit).
  - Automatically produces the import library (`.lib`) alongside the `.dll` via `-implib:` directive and registers it in `build.ninja`.
  - Uses Windows PE standard manifest resource ID `2` for DLLs (`2 24 "manifest.xml"`).
- **Manifest & Custom Icon Handling**:
  - Respects `Manifest Embed` setting from `.prj`: omits manifest resource when set to `false`, and uses custom `Manifest Path` when specified.
  - Honors custom `Icon File` from project settings and embeds it as resource ID `2 ICON`.

## [0.0.32] - 2026-11-17

### Fixed
- **Debugging & Breakpoint Support in Ninja Discrete Builds**:
  - Fixed missing DWARF debug symbols when compiling with Ninja: Clang CC rule now passes `-g` during debug builds (`$debug_flag`), matching native CVI compiler behavior.
  - Ensured all DWARF sections (`.db_info`, `.db_line`, `.db_abbv`, `.db_str`, etc.) are emitted into object files and converted to standard DWARF (`.debug_*`) via `objcopy.exe` on both intermediate and target executables.
  - Resolved issue where VS Code breakpoints were ignored during native GDB debugging sessions of Ninja-compiled executables.

### Improved
- **Homepage Installation & Build Engine Section Redesign**:
  - Restructured the section into a clean, fully responsive flex layout that never crushes or truncates installation paths regardless of panel width.
  - Added dedicated **Build Engine Banner** with clear status badges (`⚡ Ninja (Discrete Engine)` vs `⚙️ Compile.exe (Monolithic Driver)`), subtitle description, toggle checkbox, and toggle button.
  - Collapsed secondary C/C++ extension IntelliSense tools (`Sync IntelliSense`, `Diagnose`, `Repair provider`) into an accordion (`IntelliSense maintenance tools ▾`) to eliminate visual clutter and avoid user confusion.


## [0.0.31] - 2026-11-17

### Added
- **Discrete Compilation Engine with Ninja & Official NI Toolchain Components**:
  - Replaced reliance on the opaque, monolithic `Compile.exe` driver with a granular, industry-standard discrete build workflow using **Ninja**.
  - Directly drives the official National Instruments components: Clang 3.3 (`clang.exe -cc1`), Resource Compiler (`rc.exe`), and Linker (`cvilink.exe`).
  - Isolates intermediate artifacts in `.build/<project_name>/<Config>/`, keeping the project root directory clean.
  - Automatically tracks C header dependencies using Clang `-dependency-file` / `-MT` (`deps = gcc`), achieving millisecond-level incremental builds.
  - Enables user customization of Windows Resource files (`resources.in.rc`) by automatically merging project `.rc` fragments (e.g. `<project_name>.rc` or custom configured `.rc` path) with auto-generated version information, application manifests, and icons.
  - Outputs targets to `.build/` and copies final binaries (`.exe`, `.dll`, `.lib`) to the destination configured in the `.prj` file, automatically preserving compatibility with native GDB DWARF symbol injection.
  - Dedicated Ninja commands: `labwindowsCvi.buildNinja` ("Build with Ninja"), `labwindowsCvi.rebuildNinja` ("Rebuild with Ninja"), and `labwindowsCvi.cleanNinja` ("Clean (Ninja)"), accessible via Command Palette, project context menus, and Quick Actions.
- **Environment & Prerequisites Analysis ("CVI Doctor")**:
  - Automatically runs an analysis of required development tools and environment dependencies on extension startup.
  - Inspects and logs a formatted diagnostic banner to the `LabWindows/CVI` output channel covering:
    - LabWindows/CVI installations and discrete toolchain executables (`compile.exe`, `cvi.exe`, `clang.exe`, `cvilink.exe`, `rc.exe`, SDK header files, and MSVC/SDK libraries).
    - Microsoft C/C++ Extension (`ms-vscode.cpptools`).
    - Ninja Build System (`ninja.exe` path and version).
    - Debugger and helpers (32-bit & 64-bit GDB, `objcopy.exe`, and telemetry tools).
  - Provides autonomous 1-click installation for missing tools (Ninja via WinGet or direct release binary download from GitHub; GDB via WinGet; Microsoft C/C++ extension via VS Code marketplace).
  - New interactive command: `labwindowsCvi.checkPrerequisites` ("LabWindows/CVI: Check Prerequisites & Environment Analysis").

## [0.0.30] - 2026-11-16

### Fixed
- **Completely Eliminate GDB Banner and Breakpoint Noise from Debug Output Window**:
  - Fixed a routing defect where non-warning lines in the DAP `console` stream were allowed into the "LabWindows/CVI Debug Output" channel when they did not match the infrastructure blacklist.
  - Restricted the Debug Output channel to strictly whitelist legitimate debug outputs: GDB-wrapped warnings (`warning: <payload>`, `OutputDebugString: <payload>`, `&"warning: ..."`) and explicit DAP `stdout` events.
  - GDB startup banners, Free Software Foundation copyright notices, GNU licenses, URL cards, and breakpoint stop notifications (`Thread 1 hit Breakpoint ...`, source lines) are now completely ignored and kept exclusively in the standard VS Code "Debug Console".
  - Expanded diagnostic filters to suppress MIEngine architecture detection warnings (`TargetArchitecture`, `Debuggee architecture`) and symbol table line notifications.

## [0.0.28] - 2026-11-16

### Fixed
- **Reliable `DebugPrintf` & `OutputDebugString` Output Capture**:
  - Solved the issue where `DebugPrintf(...)` messages were not displayed in the dedicated "LabWindows/CVI Debug Output" window.
  - Enhanced DAP output event processor in `CviDebugOutputService` to unwrap GDB MI raw log stream records (`&"warning: ..."`), handle DAP `category: 'stdout'` events emitted by MIEngine for `IDebugOutputStringEvent2`, and capture unwrapped console output while strictly filtering debugger lifecycle and OS telemetry noise.
  - Added `line.trim()` handling to prevent regex dot (`.`) failure on trailing newlines.
  - Added explicit DAP `logging: { programOutput: true, exceptions: false, moduleLoad: false }` to the launch configuration generated by `CviBuildService` to guarantee MIEngine routes output strings to the adapter.

### Added
- **Automated Non-Interactive Test Suite & Zero-Regression Guard**:
  - Implemented a headless automated test suite running with Node.js built-in test runner (`node --test`), requiring zero external test runner dependencies and executing in under 2 seconds.
  - **Unit Tests**:
    - `cviDebugOutputService.test.ts`: Verifies GDB warning-wrapped messages, direct DAP `stdout`, `OutputDebugString:` prefixes, and comprehensive noise filtering (Windows OS telemetry, GDB MI protocol lines, MIEngine notifications, runtime error banners).
    - `cviResourceTrackerService.test.ts`: Validates CVI native memory dump parsing, byte formatting, category detection (memory, UI panels, file handles), and GDB infcall artifact exclusion.
    - `cviParser.test.ts`: Validates real CVI `.prj` file parsing, file indexing, and target path resolution across 32-bit and 64-bit build modes.
  - **Headless End-to-End Debugger Integration Test (`gdbIntegration.test.ts`)**:
    - Automatically launches GDB in MI mode non-interactively against the test executable.
    - Verifies breakpoint hit at line 29, steps over `DebugPrintf`, asserts that the exact message string is captured, triggers live resource dumping via `_CVI_Resource_DumpToFile`, and asserts clean exit.
  - **Pre-Packaging Guard**: Updated `npm run package` in `package.json` to automatically execute `npm test` prior to packaging, immediately halting if any regression or test failure is detected.
  - **CI/CD Automation (`.github/workflows/ci.yml`)**: Added a GitHub Actions workflow that executes compilation, the automated test suite, and VSIX packaging on every push and pull request.

### Fixed
- **Prevent Sidebar View Stealing During Debugging & Editor Interaction**:
  - Eliminated the issue where single-stepping (F10/F11) or clicking in the C source editor automatically switched the active sidebar from the VS Code "Run & Debug" view (`workbench.view.debug`) back to the CVI extension view container.
  - Added visibility guard (`this.view.visible`) to `cviFileSymbolsProvider.onEditorCursorMoved`, ensuring outline tree node reveal is only triggered when the CVI Outline view is actively open and visible.
- **Live Resource Tracking at Breakpoints & Debounced Stepping**:
  - Enabled live automatic Resource Tracking refresh by default (`labwindowsCvi.resourceTracking.autoRefreshOnBreakpoint: true`) when stopped at any breakpoint, pause, or entry event.
  - Added debounced background refresh (250ms) for single-stepping (`step`), providing smooth live resource inspection without introducing stepping latency.
  - Eliminated un-awaited concurrent evaluate collisions and removed unnecessary `scheduler-locking` GDB round-trips for instant atomic resource dumps.
- **Cleaned Up Debug Output Header & Footer Formatting**:
  - Removed the redundant and distracting `[LabWindows/CVI Debug Output]` prefix tag and heavy divider blocks from session start/stop notices in the Debug Output channel.

## [0.0.26] - 2026-11-16

### Fixed
- **32-Bit DWARF Section Expansion for Full Runtime Unwinding Coverage**:
  - Solved `Cannot find bounds of current function` / `0x80004004` stepping errors occurring on `InitCVIRTE` and static CVI runtime helpers.
  - Implemented automated in-place PE raw section expansion for `.debug_frame` when slack is exhausted, shifting subsequent section headers and the COFF symbol table by 512-byte increments to guarantee every unmapped code gap is covered by an FDE.
  - Neutralized `___cvi_stoppoint` entry with `ret` (`0xC3`), eliminating compiler-generated statement stepping stalls.
- **Silent Python Startup Breakpoint for 32-Bit & 64-Bit Resource Tracking**:
  - Eliminated MIEngine DAP desynchronization crashes (`Commands are only accepted when the process is stopped` / `Failed to find thread 1 for break event`) caused by GDB `continue` inside CLI breakpoint commands.
  - Introduced a silent Python startup breakpoint (`_CviTrackingInitBp`) whose `stop(self)` method returns `False`, transparently evaluating `_SetCurrentDebuggingLevel(3)` at `main` without pausing execution or emitting stop/continue events to VS Code.
  - Replaced `VirtualAlloc` scratch buffers with direct string path evaluation (`_CVI_Resource_DumpToFile("...")`), resolving live refresh syntax errors in GDB.
- **Debug Output Window Regex & Routing Hardening**:
  - Enhanced pattern matching in `CviDebugOutputService` to reliably capture `DebugPrintf(...)` and `OutputDebugStringA(...)` outputs across all GDB and MIEngine warning wrappers.

## [0.0.25] - 2026-11-16

### Added
- **Dedicated "LabWindows/CVI Debug Output" Window**:
  - Automatically captures and displays messages printed by `DebugPrintf(...)` and `OutputDebugStringA(...)` in real-time, perfectly mirroring the native LabWindows/CVI IDE "Debug Output Window".
  - Dedicated Output Channel (`LabWindows/CVI Debug Output`) with auto-reveal support (`labwindowsCvi.debug.showDebugOutputWindow`) and clear-on-start (`labwindowsCvi.debug.clearDebugOutputOnStart`).
  - Intelligent filtering service that strips GDB `warning: ` wrappers and filters out internal Windows OS telemetry noise (CTF, Shell, COM, DWM diagnostics) so only user debug output is presented.
  - Added commands `LabWindows/CVI: Show Debug Output Window` and `LabWindows/CVI: Clear Debug Output Window`.
- **Full 32-Bit & 64-Bit Resource Tracking Support**:
  - Implemented early zero-delay `tbreak main` initialization in GDB command scripts, guaranteeing that `SetEnableResourceTracking(1)` and CVI debug level 3 are activated before any user allocations occur.
  - Resilient dual-symbol calling (`_CVI_Resource_DumpToFile` / `__CVI_Resource_DumpToFile`, `_SetCurrentDebuggingLevel` / `__SetCurrentDebuggingLevel`) with automatic fallback handling across both x86 WOW64 and x64 runtimes.
  - Enabled live auto-refresh on breakpoints and stepping (`labwindowsCvi.resourceTracking.autoRefreshOnBreakpoint` defaults to `true`), allowing real-time inspection of active memory blocks, UI panels, and handles in the Resource Tracking tree view.
  - Hardened exit dump processing to capture resource leaks on application exit regardless of DAP termination timing.

## [0.0.24] - 2026-11-13

### Added
- **32-Bit (x86) Native Debugging Support**:
  - Full support for interactive debugging (breakpoints, step-over, step-into, call stack inspection, and variable watches) for 32-bit (x86 / WOW64) LabWindows/CVI executables.
  - Automated PE32 section header analysis and post-build symbol restoration matching 64-bit fidelity.
- **Automated DWARF Call Frame Information (FDE) Injection**:
  - Automatic detection and coverage of all unmapped runtime code gaps in 32-bit executables (including DLL import jump thunks `jmp *__imp_...`, static CVI runtime routines like `InitCVIRTE`, CRT startup, and `___cvi_stoppoint` stubs).
  - Injects canonical 16-byte DWARF 4 Frame Description Entries (FDEs) (`CFA = ESP + 4`, `Return = *(ESP)`) into PE section alignment slack, and neutralizes the `___cvi_stoppoint` stub entry with `ret` (`0xC3`) to prevent statement desynchronization.
  - Completely resolves the GDB 32-bit stepping stall and error (`ERROR: Unexpected GDB output from command "-exec-next ". Cannot find bounds of current function` / `Operation failed with error code 0x80004004`).
- **Autonomous GDB Detection & Provisioning**:
  - Automatically verifies GDB availability for the target architecture (x86 vs x64).
  - Prompts to autonomously download and install MinGW-w64 / WinLibs via Windows Package Manager (`winget install BrechtSanders.WinLibs.POSIX.UCRT`) with live progress notification, or via web fallback.
- **Dedicated Architecture Configuration Settings**:
  - Added `labwindowsCvi.gdbPath32` for 32-bit GDB executables (`i686-w64-mingw32-gdb.exe`).
  - Added `labwindowsCvi.gdbPath64` for 64-bit GDB executables (`x86_64-w64-mingw32-gdb.exe`).
  - Preserved `labwindowsCvi.gdbPath` as a flexible fallback.
- **Automated Extension Dependency Declaration**:
  - Added `extensionDependencies: ["ms-vscode.cpptools"]` in `package.json`, ensuring Visual Studio Code automatically installs the Microsoft C/C++ extension required by the GDB debug adapter upon extension installation.

### Fixed
- **Runtime Error Trapping (`ReportUPError`)**:
  - Fixed an unaligned instruction breakpoint offset (`ReportUPError+224`) that caused invalid opcode crashes (`SIGILL` / `STATUS_ILLEGAL_INSTRUCTION`) in 32-bit runtime builds.
  - Removed destructive GDB `return` directives on stdcall/cdecl runtime functions, preventing call-stack corruption during runtime exceptions.
- **Dynamic CVI Runtime Symbol Resolution**:
  - Dynamically dispatches between single-underscore (`_CVI_Resource_DumpToFile`, `_SetCurrentDebuggingLevel`) for 32-bit x86 targets and double-underscore (`__CVI_Resource_DumpToFile`, `__SetCurrentDebuggingLevel`) for 64-bit x64 targets.

## [0.0.23] - 2026-11-12

### Fixed
- **Process Threads Sidebar Tooltip Persistence**:
  - Eliminated the issue where hover tooltips in the sidebar "Process Threads" view would immediately vanish during 1 Hz telemetry updates.
  - Frozen tree updates during continuous 1 Hz running ticks, firing tree change notifications only on actual structural alterations (thread creation/termination or suspend/resume state changes).
- **Automatic Source Code Navigation on Debugger Pause**:
  - Resolved the problem where pressing the debugger Pause button failed to open or highlight the user's source code (due to Windows stopping on non-source OS frames such as `ntdll!DbgBreakPoint` or `user32!GetMessage`).
  - Added intelligent stack frame analysis (`navigateAndCaptureOnStop`) that inspects the stopped thread and Thread 1 (Main GUI thread) to locate the top-most frame with user CVI source code (`.c`/`.h`) and automatically opens the file and highlights the line in the editor.

### Changed
- **Process Threads Diagnostics Disabled/Inactive Styling**:
  - Added dynamic `.session-inactive` styling to the "Process Threads" webview when no active CVI debugging session is running.
  - Displays an inactive banner notice, disabled action buttons, offline status badges, and an explicit watermark on the CPU stripchart canvas until a debug session starts.
- **Nomenclature Update**:
  - Renamed the sidebar view and diagnostics panel to **"Process Threads [Experimental]"** to clearly indicate preview functionality.

## [0.0.22] - 2026-11-12

### Added
- **Ultra-Lightweight Native Process Telemetry Helper (`cvi_telemetry.exe`)**:
  - Replaced high-overhead PowerShell/WMI polling with a dedicated native C binary (`bin/cvi_telemetry.exe`) using Windows NT Native APIs (`NtQuerySystemInformation(SystemProcessInformation)` and `GetSystemTimes`).
  - Reduced CPU consumption to virtually zero (<0.1% CPU usage at 1 Hz), eliminating all system slowdowns during telemetry sampling.
  - Added command-line configurable sampling intervals and interactive `stdin` commands for thread suspension and resumption (`suspend <tid>`, `resume <tid>`).
- **Real-Time CPU Stripchart & Thread Diagnostics Webview**:
  - Integrated high-performance HTML5 canvas stripchart with dynamic Y-axis autoscaling (with fixed zero) and scrolling 60-second time window.
  - Added comprehensive thread tabular diagnostic metrics: Thread ID (TID), Name/Role, Kernel State (`Running`, `Wait`, `Suspended`), Wait Reason (`UserRequest`, `WrQueue`, `DelayExecution`, etc.), Base Priority, and exact CPU execution times.
  - Added multi-column sorting (TID, Name, Status, Priority, CPU Time) and customizable column visibility.

### Removed
- **Textual Sparkline Glyphs**:
  - Removed decorative textual sparkline glyphs from thread headers to streamline the UI and avoid unnecessary rendering overhead.

## [0.0.21] - 2026-11-11

### Removed
- **Empty Debug Memory Container**:
  - Removed the unused and empty "Memory" tree container from the Run & Debug viewlet.

### Fixed
- **Resource Tracking Service Stability**:
  - Enhanced error handling and recovery in `CviResourceTrackingService` to prevent unhandled rejection during debugger attach/detach cycles.

## [0.0.20] - 2026-11-10

### Fixed
- **Debugger Crash / Silent Exit on Multiple Breakpoint Hits**:
  - Fixed a critical heap corruption bug where the debugged target would silently crash or terminate after hitting the same breakpoint 3 or 4 times.
  - Identified root cause: synchronous GDB expression calls (`-exec call (int)__CVI_Resource_DumpToFile($cvi_buf)`) while another thread hit a breakpoint caused GDB to abandon function evaluation, corrupting the inferior process's heap and runtime state.
  - Decoupled resource inspection from synchronous breakpoint stop hooks, ensuring uninterrupted multithreaded debugging stability.

## [0.0.19] - 2026-11-10

### Consolidated
- **Unified Release Consolidation**:
  - Consolidated and harmonized all development branches into `main` in preparation for public release.
  - Combined byte-for-byte `.prj` project serialization fidelity with the complete UI & UX overhaul, multithreaded debugging diagnostics, and custom build configuration engine.
  - Fully integrated settings auto-save, process threads visualization, and extended compiler option coverage across all project types (Executable, DLL, and Static Library).

## [0.0.18] - 2026-11-10

### Fixed
- **Project (.prj) Serialization Fidelity (Static Library, Executable, DLL)**:
  - Ensured 100% byte-for-byte serialization fidelity matching native LabWindows/CVI IDE output across all project types (`Static Library`, `Executable`, and `Dynamic Link Library`).
  - **In-Place Key Replacement**: Replaced existing single-line and multi-line (`Line0001..LineXXXX`) INI key entries in-place (`replaceKeyLines`) preserving exact key ordering within sections.
  - **Multi-Line Build Actions Preservation**: Added full support for multi-line build actions (`Build Action<N> Line<NNNN>`), preventing post-build actions from being cleared on save.
  - **CVI Chunk Splitting Size**: Standardized long value string splitting (`splitCviLongValue`) to 80 characters matching native CVI line splitting rules.
  - **Macro Evaluation vs Template Preservation**: Implemented `expandCviVersionMacros` for version templates (`%company`, `%application`, `%rel_dbg`, `%arch`, `%basename`, `%filename`, `%f1..%f4`, `%p1..%p4`, `%Y`) and preserved existing unedited version fields and evaluated strings without unwanted modification.
  - **Conditional Key Writing**: Omitted unused/default keys (`Compiler Defines`, `Compile with Precompiled Include File`, `Add NI Type Info To DLL`, `Use Single Header for NI Type Info`, warning/error lists) when not present in original `.prj` or not enabled.
  - **Export Files Formatting**: Formatted DLL export entries as `Export File1`, `Export File2` replacing in-place to match native CVI conventions.
  - **Mode-Specific Output and Action Preservation**: Preserved configuration-specific target output paths and build actions when saving with scope `'all'`.

## [0.0.17] - 2026-11-10

### Added
- **Build In-Progress Activity Indicator**:
  - Added real-time visual progress feedback during build, rebuild, clean, and batch compilation operations.
  - Status bar item dynamically transforms into an animated spinner (`$(sync~spin) Building...`) while compiling.
  - Integrated `vscode.window.withProgress` notification banners showing project compilation progress.
  - Project items in the Workspace Explorer and CVI Actions views display animated busy status indicators during builds.
  - Added build concurrency guards to safely prevent conflicting overlapping compilation jobs.
- **Complete Build Options Coverage**:
  - Implemented full parser and UI coverage for native CVI build and compiler options:
    - Number of concurrent compiles (`labwindowsCvi.numberOfConcurrentCompiles` setting and project build option).
    - Function prototypes requirement (`Require Prototypes`).
    - Non-void function return values requirement (`Require Return Values`).
    - Compiler-level uninitialized local variables check (`None`, `Conservative`, `Aggressive`).
    - Quick compiler warning toggles: Unreferenced identifiers, Pointer type mismatch, Unreachable code, and Assignment in conditional.
- **Process Threads Visualization During Debugging**:
  - Added dedicated **CVI Process Threads** tree view (`labwindowsCvi.processThreads`) in the Run & Debug sidebar container.
  - Real-time thread inspection via Debug Adapter Protocol (DAP) during debugging sessions (`cppdbg` / `cvi`).
  - Automatic thread classification: Main GUI Thread, CVI Thread Pool Worker (`CmtScheduleThreadPoolFunction`), Worker Thread, and CVI Runtime Internal.
  - Expandable thread nodes displaying call stack frames with click-to-open source code navigation.
  - Process diagnostics summary with active thread counts and live CPU utilization percentage sampling.
  - View toolbar actions for manual refresh (`$(refresh)`) and pausing all threads (`$(debug-pause)`).
- **Custom Build Configurations Management ("Manage Configurations")**:
  - Full support for user-defined build configurations beyond the four standard targets (`Debug`, `Release`, `Debug64`, `Release64`).
  - Added `labwindowsCvi.manageConfigurations` command mirroring the native LabWindows/CVI dialog:
    - Create new custom configurations inheriting compiler & linker settings from any existing configuration.
    - Duplicate existing build configurations.
    - Rename custom build configurations.
    - Delete custom configurations from `.prj` files.
    - Switch active build configuration.
  - Enhanced `labwindowsCvi.selectBuildMode` and the status bar mode item to display and activate custom configurations.
  - Seamless compiler integration: passing `-config=<Name>` to `compile.exe` when building a custom configuration.

### Changed
- **Auto-Save on Change in Settings Webviews**:
  - Replaced manual "Save" buttons in Project Target Settings and Build Options panels with automatic saving on input/change/blur.
  - Text inputs are debounced (350ms) to ensure smooth typing while checkboxes and selectors save immediately.
  - Added real-time save status badge indicator (`Saved` / `Saving...`) in the header.

### Removed
- **Redundant "Open in CVI" Action Buttons**:
  - Removed "Open in CVI" buttons from the CVI Home panel and the Build Settings panel header and Overview card. (The command remains available via the Command Palette).

## [0.0.13] - 2026-11-05

### Added
- **Explicit Checkmarks for Outline Settings**:
  - Added visible checkmark symbols (`✓`) for active states in the Outline menu (`✓ Follow Cursor`, `✓ Filter on Type`, `✓ Sort By: ...`).
- **Outline Filter on Type & Focus Preservation**:
  - Added dedicated **Filter on Type** interactive filtering action allowing real-time symbol search.
  - Configured symbol selection with `preserveFocus: true` so clicking an outline item reveals the code without moving keyboard focus away from the Outline view into the editor.

## [0.0.12] - 2026-11-05

### Added
- **Outline View (PlatformIO Style)**:
  - Renamed "CVI File Symbols" view to **Outline**.
  - Extracted `#define` preprocessor macros with dedicated constant/macro icon.
  - Extracted global and file-static variables outside function bodies with variable icon.
  - Compact parameter type formatting (e.g. `panelCB(int, int, void *, int, int)` and `main(int, char * [])`).
  - Distinct `declaration` description tag for function prototypes.
  - Added **Follow Cursor** mode synchronizing outline selection with active editor cursor position.
  - Added **Sort By** options: Position (file order), Name (A-Z), and Category (Macros -> Variables -> Functions).
  - Registered `DocumentSymbolProvider` for C/C++ files, activating native VS Code Outline with integrated **Filter on Type**.

## [0.0.11] - 2026-11-04

### Added
- **Live CVI Resource Tracking & Tree View**:
  - Added dedicated **CVI Resource Tracking** view in the Run & Debug sidebar container (`labwindowsCvi.resourceTracking`).
  - Hierarchical tracking for all CVI subsystems: Dynamic Memory, User Interface & Panels, File & System Handles, Threads & Synchronization, and Communication.
  - Live resource inspection on breakpoints, stepping, and paused execution with automatic refresh (`labwindowsCvi.resourceTracking.autoRefreshOnBreakpoint`).
  - Allocation details breakdown: physical memory addresses, exact byte sizes, resource identifiers, calling source file and line number ranges.
  - Markdown resource report generator and manual refresh/clear actions.
- **Variable Name Resolution**:
  - Correlated raw CVI heap dump pointers with active stack frame symbols (`info locals`, `info args`) and DWARF debug records.
  - Replaced anonymous hexadecimal memory addresses with actual variable names (e.g. `leakedString (0x000000000047D58F0) 256 B`).
- **Artifact-Free Diagnostic Dumping (OS VirtualAlloc Bypass)**:
  - Bypassed CVI's CRT allocation hooks by allocating diagnostic dump buffers using Windows kernel `VirtualAlloc`.
  - Permanently eliminated the 65-byte phantom memory leak previously caused by GDB inferior function calls (`infcall`) allocating string paths via the debuggee CRT heap.
- **Non-Intrusive Program Exit Leak Trapping**:
  - Implemented dual-trap architecture at program teardown: silent trap on `CloseCVIRTE()` and dynamic address trapping on `main()` return (`ret`).
  - Automated exit leak notifications (`labwindowsCvi.resourceTracking.notifyOnLeaks`) differentiating between clean exits (0 leaks) and unreleased resources.
- **Runtime Error Interception & Visual Editor Diagnostics**:
  - Intercepted LabWindows/CVI compiler runtime checks (uninitialized local variables, array bounds violations, assertions: `ReportUPError`, `_UPLibReportError`, `_UPLibBreakpoint`, `CVIAssert`).
  - Prevented modal Windows dialogs (*"Non-Fatal Run-time Error"*) and external CVI IDE invocation by automatically popping the error frame using GDB `return`.
  - Configured Microsoft MIEngine with `unknownBreakpointHandling: "stop"`, eliminating disruptive VS Code red exception callout boxes.
  - Added persistent in-editor line decoration (`TextEditorDecorationType`) highlighting the offending source line with soft-red background, overview ruler marker, and inline badge (`⚠️ [LabWindows/CVI Run-Time Error Check Failed]`).
  - Auto-clearing of error decorations on resume (Continue, Step, Restart, Stop).
  - Formatted diagnostic banners emitted to the VS Code Debug Console.
- **Architecture Documentation**:
  - Added comprehensive technical reference in `RESOURCE_TRACKING.md` detailing CVI runtime internals (`cvirte.dll`), GDB integration, and diagnostic workflows.

## [0.0.2] - 2026-11-02

### Added
- **Native LabWindows/CVI Build Options Dialog**:
  - Added interactive Webview dialog for CVI Build Options (labwindowsCvi.editBuildOptions) and Safe Mode fallback (labwindowsCvi.editBuildOptionsSafeMode).
  - Multi-configuration support (Debug, Release, Debug64, Release64, or All Configurations).
  - Code generation controls: default calling convention (cdecl, stdcall), stack reserve and commit sizes, 32-bit & 64-bit image base addresses (with hexadecimal display), optimization levels, and execution profiling.
  - Debugging options: debugging levels (None, Standard, Extended) and run-time uninitialized locals detection (persisted to .cws).
  - C language features: C99 extensions and OpenMP multi-threading toggle.
  - Include files: precompiled header include configuration with interactive file picker.
  - Compiler defines: macro definitions field with interactive modal for predefined compiler macros (_CVI_, _NI_mswin32_, _WIN64, etc.).
- **Clang 3.3 Compiler Warnings Catalog**:
  - Integrated complete catalog of 139 Clang 3.3 compiler warnings matching National Instruments compile.exe internal definitions.
  - Searchable warning management dialog with real-time text filter, individual enable/disable switches, error promotion (-Werror), level default restoration, and detailed descriptions.
  - Strict roundtrip serialization into .prj (Warning List <Level>, Error List <Level>).
- **C/C++ IntelliSense Synchronization**:
  - Automatically propagates project compiler defines (/D..., -D...) and C99 settings into .vscode/c_cpp_properties.json.

### Changed
- **Target Settings vs. Build Options Realignment**:
  - Renamed previous build settings to **Target Settings** (labwindowsCvi.editTargetSettings, labwindowsCvi.editTargetSettingsSafeMode) to match official LabWindows/CVI nomenclature.
  - Preserved backward-compatible command aliases for labwindowsCvi.editBuildSettings.

## [0.0.1] - 2026-11-02

### Added
- **Native Debugging Architecture Guide**: Added comprehensive documentation in `NATIVE_DEBUGGING.md` detailing the DWARF 4 pipeline, PE/COFF section name resolution, and native GDB vs. MSVC CodeView PDB integration.
- **Custom Branding Assets**:
  - Dedicated monochromatic Activity Bar / sidebar icon (`media/cvi-tools.svg`).
  - Full-color Home Page hero and header branding icon (`media/cvi-tools-hero.svg`) with optional light/dark variant support.

### Removed
- **DDE / ActiveX Automation Bridge**: Fully decommissioned legacy DDE and ActiveX command bridges (`cvi-dde-command.ps1`, `cvi-activex-command.ps1`, `cviNativeCommandService.ts`, `cviBreakpointSyncService.ts`).
- **Sidebar "CVI Debug" View**: Removed redundant CVI Debug sidebar panel (`labwindowsCvi.debugControls`) and associated menu/status bar actions.
- **Legacy "Debug in CVI"**: Replaced external IDE debug actions with native VS Code GDB debugging.
- **Experimental MSVC PDB Pipeline**: Removed non-functional MSVC link service and PDB generation stubs.

### Added
- **CVI Project Settings Debug Button**: Added dedicated **Debug** button in the *Build and run* section of the CVI Project Settings control center.

### Changed
- **Home Page UX/UI Redesign**:
  - Replaced hardcoded inline SVG with dynamic file-based icon loading from `media/`.
  - Removed button background from top header title logo.
  - Relocated GitHub repository link to header-left alongside title logo.
  - Removed circular frame and shadow around the main hero logo, scaling icon proportionally to 74x74 px.
  - Added optional automatic home page display on VS Code startup (`labwindowsCvi.showHomeOnStartup`).
- **Build & Packaging Automation**:
  - Localized `build.cmd` to English.
  - Removed interactive pauses and added immediate error aborts preventing failed installs.
  - Automated package name and version resolution directly from `package.json`.

## [0.0.0] - 2026-10-30

### Initial Baseline Release
- Initial baseline snapshot establishing the standalone **LabWindows/CVI Tools** repository (`labwindows-cvi-tools`).
- **Workspace & Project Management**:
  - Full support for `.cws` workspaces and `.prj` projects (EXE, DLL, static library).
  - CVI folder hierarchy, file inclusion/exclusion, and build target selection.
  - Automatic detection of local National Instruments LabWindows/CVI installations.
- **Build System**:
  - Direct compilation and rebuild integration via `compile.exe`.
  - Synchronization of CVI-native pre-build, post-build, and custom build steps.
  - Compiler error/warning diagnostics reported directly in VS Code.
- **Debugging**:
  - Dedicated `cvi` debug configuration provider with Run & Debug UI and F5 shortcut integration.
  - Native GDB debugging pipeline with automated DWARF symbol conversion.
  - MSVC toolchain and PDB symbol generation support.
  - ActiveX / DDE automation bridge for the native CVI IDE debugger with VS Code Debug Adapter Protocol (DAP).
- **CVI Libraries & API Explorer**:
  - Embedded library pack management and interactive visual editor for CVI API symbols.
  - C header parsing (`.h`) to import prototypes and symbols into JSON library packs.
  - Reverse generation of C headers (`.h`) from library packs.
- **Clean-up & Pure C / CVI Focus**:
  - Removed obsolete multi-language packs, legacy test scripts, and mock runners.
  - Removed extraneous `my_util` templates and non-C execution starters to keep the extension strictly focused on ANSI C and LabWindows/CVI.
