# Native Debugging of LabWindows/CVI Projects in Visual Studio Code

This document outlines the technical journey, diagnostic analysis, and tooling architecture that enabled **full native debugging** (breakpoints, step-by-step execution, call stack inspection, and local/global variable evaluation) for National Instruments LabWindows/CVI projects inside Visual Studio Code. It details the underlying reasons why Microsoft's PDB format could not be used and why DWARF was adopted as the native solution.

---

## 1. Objective and Context

Historically, **LabWindows/CVI** projects have been tightly coupled with the proprietary National Instruments IDE for both compilation and interactive debugging. The goal of this engineering effort was to enable developers to develop and debug entirely within **Visual Studio Code**, preserving:
- The official LabWindows/CVI build toolchain (`compile.exe`, `cvilink.exe`).
- Complete binary compatibility with the CVI runtime engine (User Interface, multithreading, hardware drivers).
- A seamless, modern debugging experience: **F5** one-click launch, interactive breakpoints, variable evaluation (locals, globals, structs, pointers), and call-stack navigation across both main application executables and embedded workspace libraries (`.lib`).

---

## 2. Initial Investigation: The Microsoft PDB Approach

The conventional path for debugging C/C++ applications on Windows within Visual Studio Code (via the Microsoft C/C++ extension and the `cppvsdbg` engine) relies on Microsoft **PDB** (*Program Database*) symbol files.

### The Initial Strategy
1. Compile C source files using the CVI compiler.
2. Replace CVI's proprietary linker (`cvilink.exe`) with Microsoft's official linker (`link.exe` from Visual Studio Build Tools, invoked with `/DEBUG`).
3. Generate the application executable alongside a corresponding `.pdb` symbol database.

### Roadblocks Encountered
- **Runtime Library Collisions**: Linking CVI runtime objects (`cvistart.lib`, `cvi.lib`) with Microsoft's Universal C Runtime (`ucrt.lib`) produced symbol collisions on standard C library entry points (such as `exit`, `malloc`, etc.).
- **Unresolved Compiler Primitives**: The CVI runtime depends on internal compiler symbols (e.g., `__CompiledDebuggingLevel`, `__ExeSymbols`, `__CVILibSymbols`, and `_UP_@...` thread-local variables).
- By providing compatibility stubs and linker resolution directives (such as `/FORCE:MULTIPLE`), `link.exe` successfully produced an executable accompanied by a generated `.pdb` file.

---

## 3. Why PDB Failed: CodeView vs. DWARF

Although `link.exe` successfully generated the `.pdb` file, launching a debug session in Visual Studio Code revealed a critical failure: **breakpoints failed to bind**, and the debugger reported zero knowledge of source code lines, types, or local variables.

Binary analysis of the object files and executable headers revealed the root architectural incompatibility:

```
[LabWindows/CVI Compiler (Custom Clang 3.3)]
                 │
                 ▼ Emits exclusively DWARF 4 debug records
          Object File (.obj)
          ┌─────────────────────────┐
          │ .text / .data           │
          │ .db_info / .db_line ... │  <-- DWARF debug sections
          └─────────────────────────┘
                 │
                 ├────────────────────────────────────────┐
                 ▼                                        ▼
          [MSVC link.exe]                         [cvilink.exe (CVI)]
      Expects CodeView records                  Preserves all sections
       (.debug$S / .debug$T)                     including DWARF blocks
                 │                                        │
                 ▼                                        ▼
          "Empty" PDB                             CVI Executable
      (Only export symbols;                     (Contains full DWARF,
       no line/source mapping)                   but with truncated names)
```

1. **Incompatible Debug Record Formats**:
   - Microsoft `link.exe` expects object files to contain debug records formatted in Microsoft's proprietary **CodeView** standard (embedded in `.debug$S` for symbols and `.debug$T` for types).
   - The LabWindows/CVI compiler (which is internally built upon a customized Clang/LLVM 3.3 backend) **does not emit CodeView records**. Instead, it emits debug metadata adhering to the open-standard **DWARF** specification (specifically DWARF version 4).
2. **The Linker Outcome**:
   - Encountering DWARF sections that it did not recognize, `link.exe` silently ignored them during PDB construction.
   - Consequently, the generated `.pdb` file contained only public exported function names, but was entirely devoid of line-to-address mappings, source file associations, and local variable descriptors.
   - Without CodeView records, Microsoft-based debuggers (`cppvsdbg`) cannot locate or bind breakpoints in the source code.

---

## 4. The Breakthrough: Uncovering CVI's Internal DWARF Symbols

With PDB ruled out as architecturally non-viable without a completely different compiler, the investigation shifted to examining the native binaries produced by National Instruments' own linker (`cvilink.exe`).

Inspecting standard Debug executables with PE/COFF diagnostic tools revealed a vital discovery:
- `cvilink.exe` **fully preserves** the DWARF 4 debug tables generated by the CVI compiler.
- However, standard DWARF-compatible debuggers (such as GDB or LLDB) were unable to detect any debug symbols in the resulting binary.

### The 8-Character Section Name Restriction
In the original Microsoft PE/COFF executable specification, section headers allocated a fixed 8-byte field for section names. For historical compatibility, LabWindows/CVI stores standard DWARF debug sections using abbreviated 8-character names:

| Standard DWARF Section Name | Abbreviated CVI Section Name | Description |
|-----------------------------|------------------------------|-------------|
| `.debug_info`               | `.db_info`                   | Type, function, and variable definitions |
| `.debug_line`               | `.db_line`                   | Line number to memory address mappings |
| `.debug_abbrev`             | `.db_abbv`                   | DWARF abbreviation table |
| `.debug_str`                | `.db_str`                    | Debug string table and identifiers |
| `.debug_ranges`             | `.db_rang`                   | Memory address range lists |
| `.debug_loc`                | `.db_loc`                    | Variable location descriptors |
| `.debug_frame`              | `.db_fram`                   | Call-frame information for stack traces |

Because standard debuggers strictly search for canonical section names prefixed with `.debug_*`, they considered the CVI executable stripped of debug information.

---

## 5. The Implemented Pipeline: `objcopy` and GDB

Once the problem was identified as purely a section naming mismatch within the PE header, a non-invasive, ultra-fast post-link pipeline was established:

```
  [1] CVI Build & Link
           │ (compile.exe + cvilink.exe)
           ▼
      Target .exe with abbreviated .db_* sections
           │
  [2] Post-Build Conversion Hook (< 100 ms)
           │ (objcopy.exe --rename-section .db_*=.debug_*)
           ▼
      Target .exe with canonical DWARF sections (.debug_*)
           │
  [3] Visual Studio Code Debug Session
           │ (F5 / Run & Debug via MinGW-w64 GDB)
           ▼
      Native Debugging: Breakpoints, Variables, Call Stacks
```

### 1. Standard CVI Build
The project and its referenced workspace libraries are compiled and linked using the official CVI tools in **32-bit or 64-bit Debug** configuration (`compile.exe`, `cvilink.exe`).

### 2. Surgical Symbol Header Conversion (`objcopy`)
Immediately following link completion, an automated post-build hook runs `objcopy` (from GNU Binutils).  
In under 100 milliseconds and without recompiling or altering machine instructions, `objcopy` enables the PE long section name table and renames `.db_*` sections to standard `.debug_*`.  
Because the underlying code segment (`.text`) and data segments remain untouched, binary execution behavior is 100% faithful to the official CVI environment.

### 3. Native Debugging with GDB
Visual Studio Code initializes a debug session using the Microsoft C/C++ debug adapter (`cppdbg`) configured to invoke the target-appropriate **GDB engine** (32-bit i686 GDB for x86 targets, 64-bit GDB for x64 targets).  
GDB natively parses the restored DWARF 4 symbol hierarchy:
- Instantly maps executable instructions back to `.c` and `.h` source lines.
- Binds breakpoints accurately.
- Reconstructs accurate call stacks.
- Evaluates local variables, parameters, structs, arrays, and pointers.
- Enables seamless step-into debugging across multiple CVI **Library (.lib)** projects open within the workspace.

---

## 6. The 32-Bit (x86) Frontier: Challenges and Resolution

While 64-bit native debugging functioned reliably once `.db_*` sections were renamed, **32-bit (x86)** targets presented a distinct set of low-level architectural challenges rooted in the legacy 32-bit Windows ABI and CVI's proprietary runtime library (`cvistart.lib`).

### 6.1 Architectural Differences: PE32 (x86) vs PE32+ (x64)

| Architectural Dimension | 32-Bit (x86) Target | 64-Bit (x64) Target |
|-------------------------|---------------------|---------------------|
| **PE Magic Number** | `0x10B` (`IMAGE_NT_OPTIONAL_HDR32_MAGIC`) | `0x20B` (`IMAGE_NT_OPTIONAL_HDR64_MAGIC`) |
| **Pointer & Register Width** | 32-bit (`EAX`, `ESP`, `EBP`, `EIP`) | 64-bit (`RAX`, `RSP`, `RBP`, `RIP`) |
| **Windows Execution Subsystem** | WOW64 (*Windows 32-bit on Windows 64-bit*) | Native 64-bit Windows Executive |
| **Exception & Unwind Tables** | None required by PE ABI (Frame pointer / DWARF) | Mandatory `.pdata` / `.xdata` runtime function tables |
| **Export Symbol Mangling** | Single leading underscore (`_SymbolName`) | Double leading underscore or bare (`__SymbolName`) |
| **GDB Engine Requirement** | 32-bit i686 GDB or multiarch GDB with `i386-pe` | 64-bit x86_64 GDB |

Standard 64-bit GDB distributions (e.g. `x86_64-w64-mingw32-gdb.exe`) cannot load or inspect 32-bit PE executables, reporting `not recognized as a supported file format`. A dedicated 32-bit GDB (`i686-w64-mingw32-gdb.exe` or multiarch GDB) is strictly required for 32-bit CVI targets.

---

### 6.2 The 32-Bit Step-Over Failure: Unmapped Runtime Gaps and Stack Unwinding

The most severe hurdle in 32-bit debugging was the **Step-Over Failure**: setting a breakpoint worked, but pressing **F10 (Next / Step Over)** caused GDB to lose the current execution context entirely, emitting:

```text
ERROR: Unexpected GDB output from command "-exec-next ". Cannot find bounds of current function
Unable to step next. Operation failed with error code 0x80004004
```

#### Diagnostic Investigation: Why `next` (F10) Enters Called Functions
When stepping over a function call in GDB (`step_over_calls = STEP_OVER_ALL`):
1. GDB executes the `call` instruction using hardware single-stepping.
2. The CPU lands on the very first instruction of the target function (e.g. `push %ebp` or an import thunk `jmp *__imp_...`).
3. GDB inspects the current stack frame to verify whether it stepped into a subroutine.
   - If GDB can unwind the frame back to the caller (`main`), it detects that the current frame is *inner* to `main`.
   - It immediately inserts a temporary **step-resume breakpoint** at the return address in `main` and continues native execution until that breakpoint is hit.
4. However, in LabWindows/CVI 32-bit executables, `cvilink.exe` strips all COFF symbols, and DWARF debug records are emitted **only** for user `.c` files.
5. All runtime code—including static helpers from `cvistart.lib` (such as `InitCVIRTE`, `CloseCVIRTE`, CRT startup), import jump thunks (`jmp *__imp_...` for DLL functions like `LoadPanel`, `DisplayPanel`, `RunUserInterface`, `SetCtrlVal`), and the `___cvi_stoppoint` stub—resides in **unmapped gaps** within `.text` with zero DWARF records and zero symbol bounds.

#### The Unwinder Trap: Frame Pointer Desynchronization
When the CPU stops at the first instruction of an unmapped runtime function:
- The `call` instruction has pushed the return address onto `%esp`.
- The callee's prologue (`push %ebp; mov %esp, %ebp`) **has not executed yet**.
- Therefore, `%ebp` still contains the caller's (`main`'s) frame pointer.
- Without a DWARF FDE or symbol table entry, GDB cannot recognize that the function prologue has not run. It falls back to standard frame-pointer unwinding, reading `*(%ebp + 4)` as the return address.
- But `*(%ebp + 4)` is the return address of **`main`'s caller**!
- GDB evaluates the stack, completely skips `main`, and assumes execution jumped out of `main` into unmapped memory (`0x00405c04 in ?? ()` or `0x00404850 in ?? ()`).
- Unable to find the bounds of this unknown function, GDB cannot place the step-resume breakpoint, aborts stepping, and throws `Cannot find bounds of current function`.

---

### 6.3 The Comprehensive Solution: Gap FDE Injection & Stoppoint Neutralization

To resolve unwinding across all runtime functions and DLL import thunks without modifying NI's proprietary compiler or runtime libraries, the extension implements an automated post-build binary enhancer: `inject32BitStoppointFde`.

```
[Target .exe (PE32)]
       │
       ▼
 [1] Parse PE Header & Symbol Table
       Locate .text and .debug_frame sections
       │
       ▼
 [2] Neutralize ___cvi_stoppoint
       Patch stub entry byte to 0xC3 (RET) to prevent statement desync
       │
       ▼
 [3] Scan Existing .debug_frame FDEs
       Collect and merge all address ranges covered by user DWARF FDEs
       │
       ▼
 [4] Identify Unmapped Code Gaps in .text
       - DLL Import Jump Thunk Table (jmp *__imp_...)
       - CVI Static Runtime Helpers (InitCVIRTE, CRT startup)
       - Trailing Library Routines
       │
       ▼
 [5] Synthesize & Inject 16-byte DWARF 4 Gap FDEs
       ┌──────────────────────────────┬──────────────────────────────┐
       │ Length (4B): 0x0000000C      │ CIE Pointer (4B): 0x00000000 │
       ├──────────────────────────────┼──────────────────────────────┤
       │ Initial Location (4B): Start │ Address Range (4B): Size     │
       ├──────────────────────────────┴──────────────────────────────┤
       │ Inherits CIE 0: CFA = ESP + 4; Return Address = *(ESP)      │
       └─────────────────────────────────────────────────────────────┘
       │
       ▼
 [6] Append to .debug_frame Alignment Slack & Update VirtualSize
       │
       ▼
 #### 6.3.1 PE Section Raw Data Expansion for Complete Coverage
In PE binaries produced by `cvilink.exe`, the raw alignment slack of `.debug_frame` (difference between `SizeOfRawData` and `VirtualSize`) is frequently minimal (often only 20 bytes). A single 16-byte FDE would exhaust this slack, leaving extensive trailing static runtime helpers (such as `InitCVIRTE`, CVI memory managers, and error handlers spanning 9+ KB) unmapped. When execution stepped into or over these functions, GDB failed with:
```
ERROR: Unexpected GDB output from command "-exec-next ". Cannot find bounds of current function
(Operation failed with error code 0x80004004)
```

To guarantee that *all* unmapped runtime code intervals are covered regardless of the binary's initial slack, the extension implements an in-place **PE Section Raw Data Expansion**:
1. If the remaining section slack is less than `unhandledGaps.length * 16`, the extension calculates the required alignment multiple of 512 bytes (standard PE file alignment).
2. It expands the `.debug_frame` section on disk by inserting 512+ zero bytes directly at `PointerToRawData + SizeOfRawData`.
3. In the PE header, it increases `.debug_frame`'s `SizeOfRawData` and shifts `PointerToRawData` for all subsequent PE sections (`.idata`, `.debug`, `_data`, `_text`, `.rdata`, `.edata`, `.rsrc`) and the COFF Symbol Table pointer by the expansion size.
4. It synthesizes and injects all missing 16-byte FDEs into the expanded space, perfectly covering both DLL import jumps and the large CVI static runtime range.
5. It neutralizes the first byte of `___cvi_stoppoint` from `0x8B` (`mov eax, [esp+4]`) to `0xC3` (`ret`), allowing every compiler-injected line stoppoint to return instantly without execution jitter.

This provides 100% stable, deterministic single-stepping (F10 / F11) across both user code and National Instruments runtime libraries in 32-bit executables.
At the first instruction of *any* function or jump thunk reached by a `call` instruction:
- The return address is strictly located at `*(%esp)`.
- The stack pointer is strictly at `CFA - 4`.
- CIE 0 in `.debug_frame` defines precisely:
  - `DW_CFA_def_cfa %esp, 4`
  - `DW_CFA_offset %eip, -4`

By assigning an FDE inheriting CIE 0 to every unmapped code gap in `.text`, GDB evaluates the return address with 100% mathematical precision the instant it steps onto the entry instruction of any runtime routine or import thunk. GDB identifies `main` as the parent frame, places the step-resume breakpoint at the return address, and continues execution natively until the function call completes. Stepping over (`next`) and stepping into (`step`) operate with 100% reliability across all CVI functions and external libraries.

### 6.3b DWARF `.debug_line` Prologue Coverage Patcher (`F11` Step Into on User Functions & Function Pointers)

In both 64-bit (`x64`) and 32-bit (`x86`) CVI binaries, NI Clang often emits `.debug_line` line records beginning only at the first body statement (`firstBodyPc`), leaving the function entry prologue `[low_pc, firstBodyPc)` uncovered (`info line *low_pc` reports *"No line number information available"*). When stepping into a function or function-pointer call (`F11`) with `step-mode off`, GDB lands at `low_pc`, detects missing line info, and immediately steps back out to the caller.

`src/utils/dwarfLinePatcher.ts` (`CviGdbDebugService.patchDebugLinePrologues`) resolves this deterministically in $O(F \log L)$ after `.db_*` $\rightarrow$ `.debug_*` section renaming:
1. Parses `DW_TAG_compile_unit` (`DW_AT_stmt_list`) and `DW_TAG_subprogram` (`DW_AT_low_pc`, `DW_AT_high_pc`, `DW_AT_decl_file`, `DW_AT_decl_line`) from `.debug_info` / `.debug_abbrev`.
2. Scans existing `.debug_line` units and binary-searches each CU's sorted line rows for functions where `firstRow.address > low_pc`.
3. Appends compact DWARF 2 line coverage (`[low_pc, firstRow.address)`) at the end of each affected CU's `.debug_line` unit, shifts subsequent `DW_AT_stmt_list` offsets in `.debug_info`, and updates the binary atomically via `objcopy --update-section` with an `(mtimeMs, size)` fast-path cache for `< 1 ms` repeat launches.

---

### 6.4 Export Symbol Decoration & Dynamic Architecture Dispatch

In 32-bit x86 standard calling conventions (`cdecl` and `stdcall`), symbols exported from dynamic link libraries carry a single leading underscore:

```c
// 32-Bit cvirte.dll Export
_CVI_Resource_DumpToFile
_SetCurrentDebuggingLevel

// 64-Bit cvirte.dll Export
__CVI_Resource_DumpToFile
__SetCurrentDebuggingLevel
```

The extension inspects the target binary bitness (`cviArchitecture: 'x86' | 'x64'`) and dynamically dispatches:
- **Resource Tracking Service**: Injects `_CVI_Resource_DumpToFile` for 32-bit sessions and `__CVI_Resource_DumpToFile` for 64-bit sessions.
- **Debugging Level Control**: Directs `_SetCurrentDebuggingLevel` / `__SetCurrentDebuggingLevel` dynamically.

---

### 6.5 Runtime Error Trap Architecture (`cvi_gdb_hooks.py` & `CviResourceTrackerService`)

To prevent native NI LabWindows/CVI modal error popups (`DialogBoxIndirectParamW`) and keep all runtime and static-library faults under GDB control across both **32-bit** and **64-bit** targets (`cvirte.dll` and `instrsup.dll`):

1. **Dynamic Central Dispatcher Discovery**:
   - Historically, hooking only `ReportUPError` / `_UPLibReportError` missed internal library validation paths (e.g., `Fmt`, `Scan`, `_UPLibChkString`), which call internal unexported helpers inside `cvirte.dll`/`instrsup.dll` directly and popped up native NI dialogs. Meanwhile, nesting `silent`, temporary breakpoints, `continue`, and `return` inside GDB `commands` caused GDB MI2 to emit `*stopped` without `reason`/`frame`, which `cppdbg` (`OpenDebugAD7`) silently dropped.
   - `cvi_install_runtime_traps` in `data/scripts/cvi_gdb_hooks.py` listens for `cvirte.dll` / `instrsup.dll` loading, resolves exported `ReportUPError`, and disassembles its tail call to dynamically locate CVI's **central error dispatcher** and **`ReportRuntimeError`** without hardcoded offsets.
2. **Clean Pause & Stack Preservation**:
   - `_CviRuntimeErrorBp` (`internal=False`, no `silent`, no `return`) reads `severity` (`3` -> `FATAL`, `1`/`2` -> `CHECK`) and formatted error text on x64 (`$rcx`, `$rdx`) and x86 `cdecl` (`[esp+4]`, `[esp+8]`), emits an atomic `[CVI_RUNTIME_ERROR] severity=... msg=...` line, and returns `True` so `cppdbg` always pauses cleanly in VS Code before NI's dialog is created.
   - To avoid double-pausing on stripped 32-bit `SysWOW64\cvirte.dll`, `report_rte` reads `caller_pc` directly from `*(esp)` / `*(rsp)` at function entry instead of relying on `frame.older()`.
3. **Unconditional Legacy Modal Dialog Suppression (`_CviSuppressRteDialogBp`)**:
   - Pressing **Continue (`F5`) / Step** after a pause in `central`, calling `ReportRuntimeError` directly, or running with `labwindowsCvi.debug.breakOnRuntimeErrors` set to `false` could still enter `show_rte_dialog_build` and pop up NI's modal `DialogBoxIndirectParamW` dialog (`FATAL RUN-TIME ERROR`).
   - `cvi_install_dialog_suppressor` (always installed alongside `cvi_gdb_hooks.py`) dynamically scans `ReportRuntimeError` (following one nested wrapper on 32-bit) for the `call` compared against `0x3e8`/`0x3e9`/`0x3ea` (`Break`/`Continue`/`Kill`), hooks `show_rte_dialog_build` with an `internal=True` breakpoint, and immediately performs a `cdecl` return with `0x3e9` (`Continue`), emitting `[CVI_RUNTIME_ERROR_DIALOG_SUPPRESSED]`. Neither `DialogBoxIndirectParamW` nor its `-1` `MessageBoxW` fallback can ever execute.
4. **DAP Buffering, Toast Toggle & Fault Line Highlighting**:
   - `CviResourceTrackerService` buffers chunked DAP `output` events, coordinates `stopped` / `output` arrival in either order, rewrites raw `Hit breakpoint ...` exception banners cleanly, handles unhandled CPU exceptions (`SIGSEGV`), highlights the first user `.c` stack frame (`levels: 25`) in the editor, and gates VS Code Error/Warning toast notifications via `labwindowsCvi.debug.showRuntimeErrorToasts` (default `true`).

---

### 6.6 Dual-Architecture GDB Engine & Autonomous Setup

To provide a zero-configuration developer experience, the extension manages dual-architecture GDB discovery and automatic installation:

1. **Configuration Settings**:
   - `labwindowsCvi.gdbPath32`: Dedicated path for 32-bit GDB (`i686-w64-mingw32-gdb.exe`).
   - `labwindowsCvi.gdbPath64`: Dedicated path for 64-bit GDB (`x86_64-w64-mingw32-gdb.exe`).
   - `labwindowsCvi.gdbPath`: Global fallback path.
2. **Autonomous Toolchain Installation**:
   - When a user starts a debug session on a machine lacking GDB, the extension detects the missing tool and offers to install MinGW-w64/WinLibs automatically via Windows Package Manager (`winget install BrechtSanders.WinLibs.POSIX.UCRT`).
   - Direct web download fallback ensures support even on systems without `winget`.
3. **Automated VS Code Extension Dependencies**:
   - `package.json` declares `"extensionDependencies": ["ms-vscode.cpptools"]`. When `labwindows-cvi-tools` is installed from the Marketplace or VSIX, Visual Studio Code automatically installs the Microsoft C/C++ extension required for the GDB Debug Adapter.

---

### 6.7 LabWindows/CVI Debug Output Window (`DebugPrintf`)

In the native LabWindows/CVI IDE, calling `DebugPrintf(const char* format, ...)` directs formatted diagnostic text to a dedicated **Debug Output Window**. In Visual Studio Code, standard C/C++ debuggers do not provide this channel out-of-the-box.

#### Runtime Architecture & Trapping
1. **Under the Hood**: Disassembly of `cvirte.dll!DebugPrintf` reveals that it formats the incoming arguments onto a 1024-byte stack buffer using `vsprintf`, verifies `IsDebuggerPresent()`, and invokes the Win32 API `KERNEL32!OutputDebugStringA`.
2. **GDB Event Generation**: Under GDB on Windows, calls to `OutputDebugStringA` raise an `OUTPUT_DEBUG_STRING_EVENT` (exception code `0x40010006`). GDB catches this kernel notification and emits the payload as `warning: <message>`.
3. **Filtering & Routing Service (`CviDebugOutputService`)**:
   - A dedicated VS Code output channel is registered: **`LabWindows/CVI Debug Output`**.
   - An active `DebugAdapterTracker` listens to DAP `output` events.
   - Internal Windows OS telemetry noise (such as `ctfhandler.cpp`, `InputSwitch.dll`, `LogHr(...)`, `shell\ext`, COM/DWM diagnostics) and GDB internal warnings are intelligently filtered out.
   - Clean application messages from `DebugPrintf(...)` and `OutputDebugString(...)` are written in real-time to the dedicated channel, preserving line formatting and newlines.
   - The window is automatically focused/revealed on the first debug output when `labwindowsCvi.debug.showDebugOutputWindow` is enabled.

---

### 6.8 Resource Tracking Architecture (32-bit & 64-bit)

LabWindows/CVI provides powerful built-in tracking for dynamic memory (`malloc`, `calloc`), User Interface panels (`LoadPanel`, `NewPanel`), file handles, and synchronization primitives when built with Extended Debugging.

#### Initializing Tracking Early via Silent GDB Python Breakpoint
In native CVI, the IDE activates resource tracking before user code runs. In VS Code, inferior function calls (`-exec call`) cannot be executed while the debuggee is actively running (`stopAtEntry: false`). Attempting to use a standard GDB CLI breakpoint with `commands: silent; call ...; continue; end` causes VS Code's MIEngine DAP client to desynchronize (MIEngine receives a `*stopped` event and queries thread frames while GDB has already resumed via `continue`, aborting the session with `Commands are only accepted when the process is stopped`).

The extension solves this fundamentally by defining a **silent GDB Python Breakpoint**:
```python
python
import gdb
class _CviTrackingInitBp(gdb.Breakpoint):
    def stop(self):
        for sym in ["_SetCurrentDebuggingLevel", "__SetCurrentDebuggingLevel"]:
            try:
                gdb.parse_and_eval("(void)" + sym + "(3)")
                break
            except Exception:
                pass
        return False
try:
    _CviTrackingInitBp("main")
except Exception:
    pass
end
```
Because the Python breakpoint method `stop(self)` returns `False`, GDB executes `(void)_SetCurrentDebuggingLevel(3)` in the context of the inferior, but **does not pause execution and emits zero MI stop/running events to MIEngine**. The DAP state machine remains perfectly synchronized, while CVI debugging level 3 and resource tracking are activated before any user allocations occur.

#### Dual-Symbol Name Resolution
- 32-bit GDB symbol table: `_CVI_Resource_DumpToFile`, `_SetCurrentDebuggingLevel`.
- 64-bit GDB symbol table: `__CVI_Resource_DumpToFile`, `__SetCurrentDebuggingLevel`.
- Both `cviBuildService` and `cviResourceTrackerService` implement resilient dual-symbol calling with automatic fallback if GDB reports a symbol mismatch.

#### Direct String Dump Invocations
To dump active or leaked resources without triggering artificial heap allocations or GDB syntax errors, GDB evaluates:
```gdb
call (int)_CVI_Resource_DumpToFile("c:/path/to/cvi_res_dump.txt")
```
This is executed directly during live Refresh actions or silently at application termination (intercepting the `ret` of `main` and `CloseCVIRTE`). The extension parses the resulting report, populating the VS Code Resource Tracking tree view with allocation types, byte counts, and exact source code links.

---

## 7. Tooling Reference

The following tools were utilized during diagnostic research and in the final production pipeline:

1. **LabWindows/CVI Toolchain (`compile.exe`, `cvilink.exe`)**:
   - Performs standard compilation and linking, resolving proprietary CVI runtime dependencies and emitting DWARF 4 data.
2. **Binary Inspection Tools (`dumpbin.exe`, `objdump.exe`)**:
   - Used during reverse engineering to disassemble PE headers, inspect section flags, and analyze the discrepancy between CodeView and DWARF records.
3. **GNU Binutils (`objcopy.exe`)**:
   - Serves as the lightweight, in-place bridge that converts section headers to canonical DWARF names.
4. **GNU Debugger (`gdb.exe` via MinGW-w64 / WinLibs)**:
   - The native DWARF 4 execution engine on Windows x64 (`x86_64-w64-mingw32-gdb.exe`) and x86 WOW64 (`i686-w64-mingw32-gdb.exe`).
5. **Microsoft C/C++ Extension for VS Code (`cppdbg`)**:
   - Implements the Debug Adapter Protocol (DAP) communicating between VS Code's UI and the GDB engine.
6. **CVI Tools VS Code Extension**:
   - Orchestrates the full lifecycle: manages builds, runs the symbol conversion hook, injects DWARF FDE descriptors for 32-bit `___cvi_stoppoint` stubs, automates GDB provisioning, injects runtime-tuned GDB commands (e.g., suppressing transient thread events during `RunUserInterface()`), and binds launch actions directly to **F5** and the **Run & Debug** interface.

---

## 8. Conclusions & Architectural Benefits

- **Zero Compiler Modifications**: Uses the official CVI compiler and runtime libraries, guaranteeing full binary and timing fidelity for mission-critical industrial test systems.
- **Cross-Library Workspace Debugging**: Fully supports stepping into and inspecting code across external libraries within the same workspace.
- **Modern Developer Ergonomics**: Developers gain modern VS Code amenities (Git workflows, responsive UI, rich extensions) while retaining 100% compatibility with National Instruments hardware and software libraries.
