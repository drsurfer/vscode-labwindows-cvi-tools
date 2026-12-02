# Third-Party Notices

This repository and its distributed Visual Studio Code extension package (`.vsix`) include first-party code licensed under the [MIT License](LICENSE) together with prebuilt third-party toolchain binaries under `bin/toolchain/`.

The **MIT License** in [LICENSE](LICENSE) applies solely to the extension source code (`src/`), compiled extension bundle (`out/`), data catalogs (`data/`), templates, and the native telemetry helper (`src/native/cvi_telemetry.c` / `bin/cvi_telemetry.exe`). Each bundled third-party binary and runtime library under `bin/toolchain/` remains subject to its own upstream license terms listed below.

---

## Bundled Toolchain Components (`bin/toolchain/`)

| Component | Version / Provenance | License | Full License Text |
| :--- | :--- | :--- | :--- |
| **Ninja (`ninja.exe`)** | `1.13.2` — Ninja Build (`ninja-build/ninja`) | Apache License 2.0 | [licenses/Apache-2.0.txt](licenses/Apache-2.0.txt) |
| **GNU Debugger (`gdb.exe`)** | `18.1` — GNU gdb for MinGW-W64 x86_64 (WinLibs UCRT64, built by Brecht Sanders, r3) | GNU General Public License v3.0 or later (`GPLv3+`) | [licenses/GPL-3.0.txt](licenses/GPL-3.0.txt) |
| **GNU Binutils `objcopy` (`objcopy.exe`)** | `2.47.20260726` — GNU Binutils for MinGW-W64 x86_64 (WinLibs UCRT64, built by Brecht Sanders, r3) | GNU General Public License v3.0 or later (`GPLv3+`) | [licenses/GPL-3.0.txt](licenses/GPL-3.0.txt) |
| **GNU GCC Runtime (`libgcc_s_seh-1.dll`, `libstdc++-6.dll`)** | WinLibs MinGW-W64 GCC Runtime (UCRT64) | GPLv3+ with GCC Runtime Library Exception 3.1 | [licenses/GPL-3.0.txt](licenses/GPL-3.0.txt), [licenses/GCC-RUNTIME-LIBRARY-EXCEPTION-3.1.txt](licenses/GCC-RUNTIME-LIBRARY-EXCEPTION-3.1.txt) |
| **GNU GMP (`libgmp-10.dll`) & GNU MPFR (`libmpfr-6.dll`)** | WinLibs MinGW-W64 UCRT64 dependencies for GDB | GNU LGPL v3.0 or later / GNU GPL v3.0+ | [licenses/LGPL-3.0.txt](licenses/LGPL-3.0.txt), [licenses/GPL-3.0.txt](licenses/GPL-3.0.txt) |
| **GNU Source-Highlight (`libsource-highlight-4.dll`)** | WinLibs MinGW-W64 UCRT64 dependency for GDB | GNU General Public License v3.0 or later (`GPLv3+`) | [licenses/GPL-3.0.txt](licenses/GPL-3.0.txt) |
| **GNU libiconv (`libiconv-2.dll`) & gettext/libintl (`libintl-8.dll`)** | WinLibs MinGW-W64 UCRT64 dependencies | GNU LGPL v2.1 or later / GPL | [licenses/LGPL-2.1.txt](licenses/LGPL-2.1.txt), [licenses/LGPL-3.0.txt](licenses/LGPL-3.0.txt) |
| **Python Runtime (`libpython3.9.dll`, `bin/toolchain/lib/python3.9/`)** | Python `3.9` (WinLibs / Python Software Foundation) | Python Software Foundation License v2 (`PSF-2.0`) | [licenses/PSF-2.0-Python-3.9.txt](licenses/PSF-2.0-Python-3.9.txt) (also bundled at `bin/toolchain/lib/python3.9/LICENSE.txt`) |
| **MinGW-w64 winpthreads (`libwinpthread-1.dll`)** | WinLibs MinGW-W64 UCRT64 | MIT / BSD-3-Clause (MinGW-w64) | [licenses/MIT.txt](licenses/MIT.txt), [licenses/BSD-3-Clause.txt](licenses/BSD-3-Clause.txt) — Upstream: <https://www.mingw-w64.org/> |
| **Expat (`libexpat-1.dll`)** | WinLibs MinGW-W64 UCRT64 dependency for GDB | MIT License | [licenses/MIT.txt](licenses/MIT.txt) — Upstream: <https://libexpat.github.io/> |
| **mman-win32 (`libmman.dll`)** | WinLibs MinGW-W64 UCRT64 dependency | MIT License | [licenses/MIT.txt](licenses/MIT.txt) — Upstream: <https://github.com/alitrack/mman-win32> |
| **ncurses (`libncursesw6.dll`)** | WinLibs MinGW-W64 UCRT64 dependency for GDB TUI | MIT-like (X11/ncurses) | [licenses/X11-ncurses.txt](licenses/X11-ncurses.txt) — Upstream: <https://invisible-island.net/ncurses/> |
| **XZ Utils (`liblzma-5.dll`)** | WinLibs MinGW-W64 UCRT64 dependency | 0BSD / Public Domain | [licenses/0BSD.txt](licenses/0BSD.txt) — Upstream: <https://tukaani.org/xz/> |
| **Zstandard (`libzstd.dll`)** | WinLibs MinGW-W64 UCRT64 dependency | Dual BSD-3-Clause / GPLv2 (distributed under BSD-3-Clause) | [licenses/BSD-3-Clause.txt](licenses/BSD-3-Clause.txt) — Upstream: <https://facebook.github.io/zstd/> |
| **zlib (`zlib1.dll`)** | WinLibs MinGW-W64 UCRT64 dependency | zlib License | [licenses/Zlib.txt](licenses/Zlib.txt) — Upstream: <https://zlib.net/> |
| **xxHash (`xxhash.dll`)** | WinLibs MinGW-W64 UCRT64 dependency | BSD-2-Clause License | [licenses/BSD-2-Clause.txt](licenses/BSD-2-Clause.txt) — Upstream: <https://xxhash.com/> |

---

## Corresponding Source Availability (GNU GPLv3 / LGPL)

In accordance with Section 6 of the **GNU General Public License v3** (and the corresponding source provisions of the GNU LGPL) for the prebuilt `gdb.exe`, `objcopy.exe`, and GNU runtime/support libraries distributed under `bin/toolchain/`:

- **Binary Distribution Origin:** WinLibs standalone MinGW-w64 UCRT64 builds by Brecht Sanders (`winlibs.com` / `https://github.com/brechtsanders/winlibs_mingw`), specifically:
  - GNU GDB `18.1` (WinLibs UCRT64 `r3`)
  - GNU Binutils `2.47.20260726` (WinLibs UCRT64 `r3`)
- **Upstream Source Archives:**
  - GNU GDB: <https://www.gnu.org/software/gdb/> / <https://ftp.gnu.org/gnu/gdb/>
  - GNU Binutils: <https://www.gnu.org/software/binutils/> / <https://ftp.gnu.org/gnu/binutils/>
  - WinLibs Build Recipes & Patches: <https://github.com/brechtsanders/winlibs_mingw> / <https://winlibs.com/>
  - Ninja Build (`v1.13.2`): <https://github.com/ninja-build/ninja/releases/tag/v1.13.2>
- **Written Offer:** If you require the exact matching Corresponding Source archive (or build scripts/patches) for any GPL/LGPL binary redistributed in `bin/toolchain/` and it is no longer reachable at the upstream URLs above, please open a request via <https://github.com/drsurfer/vscode-labwindows-cvi-tools/issues> and the maintainer will provide the corresponding source package without charge (except optional media/shipping cost) for at least three years following distribution.

---

## Acknowledgements

- **JC Tools / JC Lib** (Jerry Crozet): Inspiration and foundational CVI API catalog (`Portions Copyright (c) 2026 JC Tools`).
