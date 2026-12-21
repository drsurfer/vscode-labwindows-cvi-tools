# LabWindows/CVI Tools for Visual Studio Code

Manage, build, and debug **National Instruments™ LabWindows™/CVI™** workspaces (`.cws`) and projects (`.prj`) natively from Visual Studio Code — without leaving your `.cws` / `.prj` files incompatible with the NI CVI IDE.

---

> ### About This Project
>
> **LabWindows/CVI Tools** started as an experiment to bring modern editor ergonomics, parallel builds, and integrated native debugging to ANSI C development in LabWindows/CVI while preserving 100% round-trip fidelity with native `.cws` and `.prj` files.
>
> Special thanks to **Jerry Crozet** (*JC Tools* / *JC Lib*), whose pioneering work proved that a fast, modern CVI workflow inside VS Code was achievable.

---

## Why Use LabWindows/CVI Tools in VS Code?

- **Full `.cws` & `.prj` Round-Trip Compatibility:** Open existing NI LabWindows/CVI workspaces and projects directly, edit virtual folders, build configurations, dependencies, and target settings, and keep everything compatible with the NI CVI IDE.
- **Dual Build Engine (Discrete Ninja + Legacy `compile.exe`):**
  - **Discrete Ninja Engine:** Drives NI's native toolchain (`clang.exe -cc1`, `rc.exe`, `cviprelink.exe`, `cvilink.exe`) with multi-core parallelism (`-j`), incremental dependency tracking, Function Panel (`.fp`) recursive resolution, DLL import-library/copy synchronization, and isolated `.build.<project>/` folders.
  - **Legacy Driver:** Invokes NI `compile.exe` directly when needed, with concise NI-style primary output (`LabWindows/CVI`) and full raw logs in `LabWindows/CVI Build Trace`.
  - Supports **Build** (`Ctrl+Shift+B`), **Rebuild**, **Clean**, **Batch Build** (including custom build configurations), and **Compile File** (`Ctrl+F7`), with clean configuration pickers free of legacy CLI flags.
- **Modern Target Settings & Build Options UI:**
  - Sidebar-driven **Target Settings** for **Executable**, **Dynamic Link Library**, and **Static Library** targets (`Application` with live `32×32` icon preview, `Runtime`, `Version & Signing` with live macro **Preview substitutions** and `Increment Version Numbers` Release auto-increment, `Build steps`, `Run & Debug`, `Dependencies`, and `Misc`), served with externalized assets and strict nonce CSP.
  - **Build Options** editor featuring the full catalog of **139 Clang 3.3 warnings** with search, enable/disable, and promote-to-error controls.
  - Automatic **C/C++ IntelliSense** synchronization (`c_cpp_properties.json` + custom configuration provider) with `_CVI_`, NI SDK headers, project defines, `cppStandard: "c++14"` to prevent NI Clang 3.3 downgrade warnings, and a startup Output panel guard keeping **LabWindows/CVI** in focus.
  - C **Outline** with **declaration → implementation** jump (double-click or right-click **Go to Implementation**, same-file and cross-file `.h` → `.c`) and automatic empty-state reset when source tabs close.
- **Native GDB Debugging & Resource Tracking:**
  - Zero-dependency bundled toolchain (`ninja.exe`, `gdb.exe`, `objcopy.exe`, Python 3.9) — no MSYS2 or manual setup required.
  - Automatic PE DWARF symbol injection for step-into debugging, `DebugPrintf` / `OutputDebugString` capture, runtime & static-library error interception across `cvirte.dll` / `instrsup.dll` (`ReportUPError` / `ReportRuntimeError`) with unconditional suppression of legacy NI modal error dialogs (`DialogBoxIndirectParamW`) even on **Continue** (plus configurable `labwindowsCvi.debug.showRuntimeErrorToasts`), **Resource & Leak Tracking** (memory, panels, file handles), and live **CPU Stripchart & Thread Monitor**.
- **Developer Productivity Helpers:**
  - Integrated **CVI Library & API Explorer** (`JC Lib`), CVI snippets, Doxygen function headers, `Actions -> Tools` utility suite (**Character Table / Converter**, **Color Value Picker**, **Digital Filter Designer**, **Number / Bit Converter**, **Truth Table / FSM Designer**), VS Code Task Provider (`cvi`), `cvi-build` CLI, and GitHub Copilot Language Model Tools.

---

## Requirements

- **Visual Studio Code** `^1.90.0` (Windows)
- **National Instruments LabWindows/CVI** (`2015`/`SP1`, `2017`/`SP1`, `2019`, `2020`, or `2026`) installed on Windows.
- *(Recommended for native debugging & IntelliSense)*: [C/C++ Extension for VS Code](https://marketplace.visualstudio.com/items?itemName=ms-vscode.cpptools).

---

## Quick Start

1. Open a folder containing your `.cws` workspace or `.prj` project in VS Code (or use **Open Workspace or Project...** from the **LabWindows/CVI** sidebar).
2. Click the **LabWindows/CVI** icon in the Activity Bar to browse projects, virtual folders, and source files.
3. Use the **Actions** view (`Build`, `Run`, `Tools`) or the **Status Bar** (`Debug x86`/`Release x86`/`Debug x64`/`Release x64`/`Custom`, `EXE`/`DLL`/`LIB`, Build, Run, Debug) to build with `Ctrl+Shift+B`, compile a single file with `Ctrl+F7`, and debug with `F5`.

---

## Disclaimer & Trademark Notice

> **Important Notice:**
>
> **LabWindows™**, **LabWindows/CVI™**, and **NI™** are trademarks or registered trademarks of **National Instruments Corporation** (an Emerson company).
>
> This extension is an independent open-source project and is **not** endorsed by, affiliated with, sponsored by, or associated in any way with National Instruments Corporation. All trademarks and registered trademarks belong to their respective owners.

---

## License

This project is licensed under the [MIT License](LICENSE).

- Copyright (c) 2026 DrSurfer
- Portions Copyright (c) 2026 JC Tools

### Third-Party Bundled Tools

This extension bundles prebuilt standalone toolchain binaries under `bin/toolchain/` (`ninja.exe`, `gdb.exe`, `objcopy.exe`, Python 3.9, and WinLibs MinGW-w64 runtime DLLs), each governed by its own open-source license (**Apache-2.0**, **GPLv3+**, **LGPL**, **PSF-2.0**, and permissive licenses). See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) and the [licenses/](licenses/) directory for full license texts and source-availability notices.
