# CVI Extension & Tools — Development TODO List

## UI & UX Enhancements

- [x] **Build in-progress activity indicator**
  - Provide visible progress feedback while a build, rebuild, or batch compile is running (e.g., animated status bar spinner `$(sync~spin)`, `vscode.window.withProgress` notification banner, and tree item busy state).

- [x] **Complete Build Options coverage**
  - Implement the remaining compiler and build settings that were initially omitted or deferred.
    Specifically: number of concurrent compiles

- [x] **Process threads visualization during debugging**
  - Display and inspect all active execution threads of the debugged process in the VS Code debug interface.
  - Integrate with CVI threading APIs (`CmtScheduleThreadPoolFunction`, worker threads) and GDB thread data (`info threads`, Thread Call Stack) for
    enhanced multi-threaded diagnostics, possibly in a dedicated view in the left sidebar Run & Debug. 
    A plus (but not mandatory) would be a CPU usage (by the process, by the thread) graph as Visual Studio does.

- [x] **Remove explicit settings saving (auto-save on change)**
  - Transition settings panels (Project Target Settings, Build Options) from manual "Save" buttons to immediate auto-save on change/blur, aligning with modern VS Code UX.

- [x] **Remove "Open in CVI" action buttons**
  - Remove redundant "Open in CVI" buttons from settings webview panels, toolbars, and views.

- [x] **Custom build configurations management ("Manage Configurations")**
  - Support user-defined build configurations beyond the four standard targets (`Debug`, `Release`, `Debug64`, `Release64`).
  - Mirror the native LabWindows/CVI "Manage Configurations" feature (create, duplicate, rename, delete configurations, and customize target settings per configuration).

- [x] **Project (.prj) Serialization Fidelity (Static Library, Executable, DLL)**
  - Ensure 100% byte-for-byte serialization fidelity matching native LabWindows/CVI IDE output across all project types.
  - In-place key replacement (`replaceKeyLines`) preserving exact key ordering within sections.
  - Multi-line build action preservation (`Build Action<N> Line<NNNN>`), chunk splitting size standardization (80 chars), and version macro template preservation (`%company`, `%application`, `%rel_dbg`, etc.).

- [x] **Remove "Open the CVI home page" action**
  - Locate and remove the action button/link in the empty workspace view (`package.json`, views, and command contributions).
  - Justification: Action is obsolete, redundant, and confusing.

- [x] **Home page activation guard (single instance on startup)**
  - Ensure the CVI Home Page opens on extension activation only if an instance is not already open.
  - Avoid creating duplicate tabs or bringing focus redundantly if already active/open.

- [x] **Recent Workspaces & Projects list**
  - Implement a "Recent" section or quick-pick list for workspaces (`.cws`) and projects (`.prj`).
  - *Investigation / Architecture decision needed:* Define interaction behavior when selecting a standalone project (`.prj`):
    - Determine whether to automatically locate and open the associated parent CVI workspace (`.cws`), or
    - Open the project standalone in temporary workspace context, or
    - Prompt user to pick/confirm the workspace context.

- [x] **Project Tree View improvements: Native CVI layout & ordering**
  - Mirror the native LabWindows/CVI project tree behavior:
    - Eliminate automatic disk/synthetic folder hierarchies.
    - Support user-defined virtual folders and manual reordering of folders and files matching native CVI semantics.
    - Preserve and synchronize the exact folder and file order within the `.prj` file.
    - Combine this faithful CVI-style structure with modern tree view capabilities (drag-and-drop reordering, badges, quick filtering, contextual actions, multi-select).
    - Contextual menu option "Show Full Pathnames" with checkmark toggle to display full paths vs file names.

- [x] **Streamline and rationalize the "CVI Actions" view**
  - Many rows currently only show read-only status (e.g., Target Type, Build Mode, Command Line, Working Directory, Environment).
  - Make these rows interactive/clickable:
    - Clicking *Build mode* triggers mode selection (`labwindowsCvi.selectBuildMode`).
    - Clicking *Target type* opens target configuration or switches target type (`labwindowsCvi.selectTargetType`).
    - Clicking *Command line* / *Working directory* / *Environment* prompts for input directly (`quickActions.edit...`).
    - Clicking *Build steps* and *Dependencies* opens CVI Project Settings directly focused on the corresponding tabs.
  - Consolidate and declutter redundant action items.

- [x] **Evaluate removal of "Safe Mode" options**
  - Review the necessity of "Project Build Settings (Safe Mode)" and related safe-mode fallbacks across the extension.
  - Determine if modern VS Code webview reliability and native fallbacks make safe mode obsolete, and remove or replace it with a cleaner alternative if feasible.
  - *Result:* Safely removed obsolete QuickPick-based Safe Mode fallbacks across the extension.


---

## Major Architecture & Feature Roadmap

- [x] **Native discrete compilation using Ninja & official NI toolchain components**
  - Transition away from executing heavy batch scripts generated by CVI's `Compile.exe` driver.
  - Implemented modern, high-speed `build.ninja` generator orchestrating individual CVI components: Clang (`clang.exe -cc1`), Resource Compiler (`rc.exe`), and Linker (`cvilink.exe`).
  - Supports automatic header dependency tracking via Clang `-dependency-file` (`deps = gcc`).
  - Enables user customization of Windows Resource files (`resources.in.rc`) by automatically merging project `.rc` fragments.
  - Supports automatic 1-click installation of Ninja via WinGet or direct release download.
  - Coexists side-by-side with the default `Compile.exe` driver via dedicated commands (`Build (Ninja)`, `Rebuild (Ninja)`, `Clean (Ninja)`), context menus, and Quick Actions view.

- [ ] **Evaluate compilation with alternative compilers**
  - Assess feasibility, architecture, and requirements to support compiling LabWindows/CVI projects with compilers other than the default CVI toolchain (e.g., Clang, GCC/MinGW, MSVC)
  
- [ ] **UIR (User Interface Resource) Editor**
  - Research feasibility and architecture of a custom UIR editor inside VS Code.
  - **Reverse Engineering**: Analyze binary `.uir` file structure and/or round-trip translation with `.uir` / `.h` code generation.
  - Formulate scope: inspector, visual editor, or code-synchronized UI resource tool.

- [ ] **Distribution & installer generation management (MSI & NI Package Manager)**
  - Parse, manage, and configure LabWindows/CVI distribution and installer specification files (`.cds` / native distribution settings).
  - Support automated building and packaging of Windows Installer packages (`.msi`) and NI Package Manager packages (`.nipkg`).

- [ ] **Remote debugging support**
  - Research and architect remote debugging capabilities for LabWindows/CVI targets deployed on remote machines or headless test benches.
  - Support remote GDB connection (e.g., `gdbserver` over TCP/IP or SSH) with configurable target host/port and path mapping for source and symbols.
