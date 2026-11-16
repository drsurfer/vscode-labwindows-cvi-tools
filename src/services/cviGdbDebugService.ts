import * as cp from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';

export class CviGdbDebugService {
  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly output: vscode.OutputChannel,
    private readonly traceOutput: vscode.OutputChannel
  ) {}

  /**
   * Discovers gdb.exe from architecture-specific settings, generic settings, PATH, or common install locations.
   */
  async findGdb(is64: boolean = true): Promise<string | undefined> {
    const config = vscode.workspace.getConfiguration('labwindowsCvi');
    
    // 1. Architecture-specific custom path setting
    const customArchGdb = is64
      ? config.get<string>('gdbPath64', '').trim()
      : config.get<string>('gdbPath32', '').trim();
    if (customArchGdb && fs.existsSync(customArchGdb)) {
      return customArchGdb;
    }

    // 2. Generic custom path setting
    const customGdb = config.get<string>('gdbPath', '').trim();
    if (customGdb && fs.existsSync(customGdb)) {
      return customGdb;
    }

    // 3. Check PATH via where.exe
    const whereGdb = this.findExecutableInPath('gdb.exe');
    if (whereGdb) {
      return whereGdb;
    }

    // 4. Common installation paths
    const userProfile = process.env.USERPROFILE || '';
    const winGetPackages = path.join(userProfile, 'AppData', 'Local', 'Microsoft', 'WinGet', 'Packages');

    const commonPaths32 = [
      'C:\\mingw32\\bin',
      'C:\\msys64\\mingw32\\bin',
      'C:\\msys64\\ucrt32\\bin',
      'C:\\TDM-GCC-32\\bin'
    ];

    const commonPaths64 = [
      'C:\\mingw64\\bin',
      'C:\\msys64\\mingw64\\bin',
      'C:\\msys64\\ucrt64\\bin',
      'C:\\TDM-GCC-64\\bin',
      'C:\\tools\\mingw64\\bin'
    ];

    // If searching for 32-bit target, look in dedicated 32-bit locations first
    if (!is64) {
      if (fs.existsSync(winGetPackages)) {
        const found32 = this.searchWinGetDir(winGetPackages, 'gdb.exe', false);
        if (found32) return found32;
      }
      for (const dir of commonPaths32) {
        const fullPath = path.join(dir, 'gdb.exe');
        if (fs.existsSync(fullPath)) return fullPath;
      }
    }

    // Check WinGet packages (64-bit / default WinLibs)
    if (fs.existsSync(winGetPackages)) {
      const found = this.searchWinGetDir(winGetPackages, 'gdb.exe', true);
      if (found) return found;
    }

    // Check 64-bit common paths (x86_64 GDB also cleanly debugs 32-bit WoW64 targets with injected DWARF FDE)
    for (const dir of commonPaths64) {
      const fullPath = path.join(dir, 'gdb.exe');
      if (fs.existsSync(fullPath)) return fullPath;
    }

    return undefined;
  }

  /**
   * Ensures GDB is available. If missing, prompts the user and can install it autonomously via WinGet.
   */
  async ensureGdb(is64: boolean = true): Promise<string | undefined> {
    const existing = await this.findGdb(is64);
    if (existing) {
      return existing;
    }

    const installAction = 'Install GDB Automatically';
    const settingsAction = 'Configure Path Manually';
    const answer = await vscode.window.showErrorMessage(
      `GDB (GNU Debugger) was not found on your system. It is required for native LabWindows/CVI debugging in VS Code. Would you like to install it automatically?`,
      installAction,
      settingsAction,
      'Cancel'
    );

    if (answer === settingsAction) {
      await vscode.commands.executeCommand('workbench.action.openSettings', 'labwindowsCvi.gdbPath');
      return undefined;
    }

    if (answer !== installAction) {
      return undefined;
    }

    const wingetExe = this.findExecutableInPath('winget.exe');
    if (!wingetExe) {
      const openWeb = 'Open WinLibs Website';
      const webAnswer = await vscode.window.showWarningMessage(
        'WinGet package manager was not found on this system. Please download and install MinGW-w64 / GDB from WinLibs.',
        openWeb,
        'Cancel'
      );
      if (webAnswer === openWeb) {
        await vscode.env.openExternal(vscode.Uri.parse('https://winlibs.com/'));
      }
      return undefined;
    }

    const success = await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: 'LabWindows/CVI: Installing GDB via WinGet (BrechtSanders.WinLibs.POSIX.UCRT)...',
        cancellable: false
      },
      async (progress) => {
        progress.report({ message: 'Downloading and installing package...' });
        return await new Promise<boolean>((resolve) => {
          this.output.appendLine('[CVI Tools] Starting automatic GDB installation via WinGet...');
          const proc = cp.spawn(
            wingetExe,
            [
              'install',
              '--id', 'BrechtSanders.WinLibs.POSIX.UCRT',
              '--silent',
              '--accept-package-agreements',
              '--accept-source-agreements'
            ],
            { windowsHide: true }
          );

          proc.stdout?.on('data', (d) => this.output.append(d.toString()));
          proc.stderr?.on('data', (d) => this.output.append(d.toString()));

          proc.on('close', (code) => {
            if (code === 0) {
              this.output.appendLine('[CVI Tools] GDB installed successfully via WinGet.');
              resolve(true);
            } else {
              this.output.appendLine(`[CVI Tools] WinGet exited with code ${code}.`);
              resolve(false);
            }
          });

          proc.on('error', (err) => {
            this.output.appendLine(`[CVI Tools] WinGet process error: ${err.message}`);
            resolve(false);
          });
        });
      }
    );

    if (success) {
      vscode.window.showInformationMessage('GDB was installed successfully. Resuming debugging...');
      return await this.findGdb(is64);
    } else {
      vscode.window.showErrorMessage(
        'Automatic GDB installation failed. Please run "winget install BrechtSanders.WinLibs.POSIX.UCRT" manually or configure labwindowsCvi.gdbPath in settings.'
      );
      return undefined;
    }
  }

  /**
   * Discovers objcopy.exe from settings, alongside GDB, PATH, or common locations.
   */
  async findObjcopy(gdbPath?: string): Promise<string | undefined> {
    const config = vscode.workspace.getConfiguration('labwindowsCvi');
    const customObjcopy = config.get<string>('objcopyPath', '').trim();
    if (customObjcopy && fs.existsSync(customObjcopy)) {
      return customObjcopy;
    }

    // Check same directory as gdb.exe if provided
    if (gdbPath) {
      const neighbor = path.join(path.dirname(gdbPath), 'objcopy.exe');
      if (fs.existsSync(neighbor)) {
        return neighbor;
      }
    }

    // Check PATH via where.exe
    const whereObjcopy = this.findExecutableInPath('objcopy.exe');
    if (whereObjcopy) {
      return whereObjcopy;
    }

    // Common installation paths
    const userProfile = process.env.USERPROFILE || '';
    const commonPaths = [
      path.join(userProfile, 'AppData', 'Local', 'Microsoft', 'WinGet', 'Packages'),
      'C:\\mingw64\\bin',
      'C:\\mingw32\\bin',
      'C:\\msys64\\mingw64\\bin',
      'C:\\msys64\\mingw32\\bin',
      'C:\\msys64\\ucrt64\\bin',
      'C:\\msys64\\ucrt32\\bin',
      'C:\\TDM-GCC-64\\bin'
    ];

    for (const dir of commonPaths) {
      if (dir.includes('WinGet')) {
        const found = this.searchWinGetDir(dir, 'objcopy.exe', true) || this.searchWinGetDir(dir, 'objcopy.exe', false);
        if (found) return found;
      } else {
        const fullPath = path.join(dir, 'objcopy.exe');
        if (fs.existsSync(fullPath)) return fullPath;
      }
    }

    return undefined;
  }

  /**
   * Renames CVI's abbreviated DWARF section names (.db_*) into standard DWARF names (.debug_*)
   * using objcopy.exe so that GDB can load all line numbers, variables and types.
   * For 32-bit (x86) PE binaries, also injects an FDE for the frameless stoppoint stub
   * to ensure seamless stepping and call-stack unwinding in GDB.
   */
  async enableDwarfSymbols(executablePath: string, objcopyPath?: string): Promise<boolean> {
    const resolvedObjcopy = objcopyPath ?? await this.findObjcopy();
    if (!resolvedObjcopy) {
      this.output.appendLine('[GDB Debug] Warning: objcopy.exe not found. DWARF symbols may not be recognized by GDB.');
      this.output.appendLine('  Install MinGW/WinLibs (e.g. winget install BrechtSanders.WinLibs.POSIX.UCRT) or configure labwindowsCvi.objcopyPath.');
      return false;
    }

    const args = [
      '--long-section-names', 'enable',
      '--rename-section', '.db_info=.debug_info',
      '--rename-section', '.db_abbv=.debug_abbrev',
      '--rename-section', '.db_line=.debug_line',
      '--rename-section', '.db_pnam=.debug_pubnames',
      '--rename-section', '.db_str=.debug_str',
      '--rename-section', '.db_ref=.debug_ranges',
      '--rename-section', '.db_fram=.debug_frame',
      '--rename-section', '.db_loc=.debug_loc',
      executablePath
    ];

    this.output.appendLine(`[GDB Debug] Enabling DWARF debug symbols on ${path.basename(executablePath)}...`);
    this.traceOutput.appendLine(`[GDB Debug] Executing: "${resolvedObjcopy}" ${args.join(' ')}`);

    const startTime = Date.now();
    const result = cp.spawnSync(resolvedObjcopy, args, {
      windowsHide: true,
      encoding: 'utf8'
    });

    const durationMs = Date.now() - startTime;
    if (result.status !== 0) {
      this.output.appendLine(`[GDB Debug] objcopy failed (exit code ${result.status}): ${result.stderr || result.stdout}`);
      return false;
    }
    this.output.appendLine(`[GDB Debug] DWARF section symbols restored successfully (${durationMs} ms).`);

    // For 32-bit (x86) PE binaries, inject a DWARF FDE for the frameless ___cvi_stoppoint stub
    try {
      this.inject32BitStoppointFde(executablePath);
    } catch (err: any) {
      this.output.appendLine(`[GDB Debug] Warning: 32-bit stoppoint FDE processing note: ${err?.message || err}`);
    }

    return true;
  }

  /**
   * Injects a 16-byte DWARF Frame Description Entry (FDE) for the frameless ___cvi_stoppoint
   * stub in 32-bit PE binaries. This enables GDB to unwind the call stack to the caller
   * (e.g. main) and execute 'next' / 'step' over statements seamlessly without losing function bounds.
   */
  private inject32BitStoppointFde(executablePath: string): void {
    if (!fs.existsSync(executablePath)) return;
    const buf = fs.readFileSync(executablePath);
    if (buf.length < 0x200) return;

    // 1. Validate DOS & PE headers
    const peOffset = buf.readUInt32LE(0x3c);
    if (peOffset + 0x100 > buf.length) return;
    if (buf.readUInt32LE(peOffset) !== 0x00004550) return; // 'PE\0\0'

    // 2. Machine type check: only 32-bit x86 (0x014C) requires this injection
    const machine = buf.readUInt16LE(peOffset + 4);
    if (machine !== 0x014c) {
      return; // 64-bit binaries have .pdata runtime tables and need no injection
    }

    const numSections = buf.readUInt16LE(peOffset + 6);
    const optHdrSize = buf.readUInt16LE(peOffset + 20);
    const secHdrStart = peOffset + 24 + optHdrSize;
    if (secHdrStart + (numSections * 40) > buf.length) return;

    const imageBase = buf.readUInt32LE(peOffset + 24 + 28);
    const symTabOff = buf.readUInt32LE(peOffset + 12);
    const numSyms = buf.readUInt32LE(peOffset + 16);
    const strTabOff = symTabOff + (numSyms * 18);

    const getSectionName = (shOffset: number): string => {
      const raw = buf.toString('ascii', shOffset, shOffset + 8).replace(/\0+$/, '');
      if (raw.startsWith('/')) {
        const off = parseInt(raw.substring(1), 10);
        if (!isNaN(off) && strTabOff + off < buf.length) {
          let end = strTabOff + off;
          while (end < buf.length && buf[end] !== 0) end++;
          return buf.toString('ascii', strTabOff + off, end);
        }
      }
      return raw;
    };

    interface PeSectionInfo {
      name: string;
      headerOffset: number;
      virtualSize: number;
      virtualAddress: number;
      sizeOfRawData: number;
      pointerToRawData: number;
    }

    let textSec: PeSectionInfo | undefined;
    let debugFrameSec: PeSectionInfo | undefined;

    for (let i = 0; i < numSections; i++) {
      const sh = secHdrStart + (i * 40);
      const name = getSectionName(sh);
      const sec: PeSectionInfo = {
        name,
        headerOffset: sh,
        virtualSize: buf.readUInt32LE(sh + 8),
        virtualAddress: buf.readUInt32LE(sh + 12),
        sizeOfRawData: buf.readUInt32LE(sh + 16),
        pointerToRawData: buf.readUInt32LE(sh + 20)
      };
      if (name.toLowerCase() === '.text') {
        textSec = sec;
      } else if (name.toLowerCase() === '.debug_frame' || name.toLowerCase() === '.db_fram') {
        debugFrameSec = sec;
      }
    }

    if (!textSec || !debugFrameSec) {
      return;
    }

    // 3. Optional: Neutralize ___cvi_stoppoint stub to immediate return (0xC3)
    // In CVI Debug builds, compile.exe injects 'call ___cvi_stoppoint' before every statement.
    // Neutralizing the entry to 'ret' prevents unnecessary execution stalls and instruction desync.
    const textStart = textSec.pointerToRawData;
    const textEnd = Math.min(textStart + textSec.sizeOfRawData, buf.length);
    let modified = false;

    for (let i = textStart; i < textEnd - 24; i++) {
      if (buf[i] === 0x8b && buf[i + 1] === 0x44 && buf[i + 2] === 0x24 && buf[i + 3] === 0x04) {
        let foundOr = false;
        for (let k = i + 4; k < i + 14 && k < textEnd; k++) {
          if (buf[k] === 0x0a && buf[k + 1] === 0x08) {
            foundOr = true;
            break;
          }
        }
        if (foundOr && buf[i] !== 0xc3) {
          buf[i] = 0xc3;
          modified = true;
          this.output.appendLine(`[GDB Debug] Neutralized 32-bit stoppoint stub to immediate return at offset 0x${i.toString(16)}.`);
          break;
        }
      }
    }

    const textStartVma = imageBase + textSec.virtualAddress;
    const textEndVma = textStartVma + textSec.virtualSize;

    // 4. Scan existing FDEs in .debug_frame
    const dfStart = debugFrameSec.pointerToRawData;
    const dfEnd = dfStart + debugFrameSec.virtualSize;
    let cur = dfStart;
    interface FdeInterval {
      initPc: number;
      range: number;
      end: number;
    }
    const existingFdes: FdeInterval[] = [];

    while (cur < dfEnd - 12 && cur + 12 <= buf.length) {
      const len = buf.readUInt32LE(cur);
      if (len === 0 || len === 0xffffffff || cur + 4 + len > dfEnd) break;
      const ciePtr = buf.readUInt32LE(cur + 4);
      if (ciePtr !== 0xffffffff) {
        const initPc = buf.readUInt32LE(cur + 8);
        const range = buf.readUInt32LE(cur + 12);
        existingFdes.push({ initPc, range, end: initPc + range });
      }
      cur += 4 + len;
    }

    // Sort and merge existing FDE intervals
    existingFdes.sort((a, b) => a.initPc - b.initPc);
    const merged: FdeInterval[] = [];
    for (const f of existingFdes) {
      if (merged.length === 0) {
        merged.push({ initPc: f.initPc, range: f.range, end: f.end });
      } else {
        const last = merged[merged.length - 1];
        if (f.initPc <= last.end) {
          last.end = Math.max(last.end, f.end);
          last.range = last.end - last.initPc;
        } else {
          merged.push({ initPc: f.initPc, range: f.range, end: f.end });
        }
      }
    }

    // 5. Identify unmapped gaps in .text (static CVI runtime helpers, import jump thunks, CRT startup)
    // Any function called without a DWARF FDE causes GDB step-over to lose stack frame bounds.
    const gaps: { start: number; end: number; size: number }[] = [];
    let prevEnd = textStartVma;
    for (const m of merged) {
      if (m.initPc > prevEnd + 16) {
        gaps.push({ start: prevEnd, end: m.initPc, size: m.initPc - prevEnd });
      }
      prevEnd = Math.max(prevEnd, m.end);
    }
    if (prevEnd < textEndVma) {
      gaps.push({ start: prevEnd, end: textEndVma, size: textEndVma - prevEnd });
    }

    // Filter out gaps that are already covered by existing FDEs
    const unhandledGaps = gaps.filter((g) => {
      return !existingFdes.some((f) => f.initPc <= g.start && f.end >= g.end);
    });

    if (unhandledGaps.length === 0 && !modified) {
      return; // All .text code already covered
    }

    // 6. Inject 16-byte FDEs into .debug_frame alignment slack
    // Each FDE inherits CIE 0: CFA = ESP+4, Return Address = *(ESP).
    // On x86, at the first instruction of any called function, the return address is strictly at *(ESP).
    // This allows GDB to identify 'main' (or caller) as parent frame and set step-resume breakpoints seamlessly.
    let currentBuf = buf;
    const neededBytes = unhandledGaps.length * 16;
    let availableSlack = debugFrameSec.sizeOfRawData - debugFrameSec.virtualSize;

    // Expand section raw data if slack is insufficient to hold all unmapped code intervals
    if (availableSlack < neededBytes) {
      const expandBytes = Math.ceil((neededBytes - availableSlack + 64) / 512) * 512;
      const insertPoint = debugFrameSec.pointerToRawData + debugFrameSec.sizeOfRawData;
      currentBuf = Buffer.concat([
        buf.subarray(0, insertPoint),
        Buffer.alloc(expandBytes),
        buf.subarray(insertPoint)
      ]);

      // Update .debug_frame SizeOfRawData in PE section header
      currentBuf.writeUInt32LE(debugFrameSec.sizeOfRawData + expandBytes, debugFrameSec.headerOffset + 16);
      debugFrameSec.sizeOfRawData += expandBytes;

      // Adjust PointerToRawData for all sections located after the expansion point
      for (let i = 0; i < numSections; i++) {
        const sh = secHdrStart + (i * 40);
        const ptr = currentBuf.readUInt32LE(sh + 20);
        if (ptr >= insertPoint) {
          currentBuf.writeUInt32LE(ptr + expandBytes, sh + 20);
        }
      }

      // Adjust COFF Symbol Table pointer if located after the expansion point
      const symPtr = currentBuf.readUInt32LE(peOffset + 12);
      if (symPtr >= insertPoint) {
        currentBuf.writeUInt32LE(symPtr + expandBytes, peOffset + 12);
      }

      availableSlack = debugFrameSec.sizeOfRawData - debugFrameSec.virtualSize;
      modified = true;
      this.output.appendLine(`[GDB Debug] Expanded .debug_frame raw section by ${expandBytes} bytes to accommodate all runtime unwinding FDEs.`);
    }

    let writeOffset = debugFrameSec.pointerToRawData + debugFrameSec.virtualSize;
    let injectedCount = 0;

    for (const gap of unhandledGaps) {
      if (writeOffset + 16 > currentBuf.length) {
        break;
      }
      currentBuf.writeUInt32LE(12, writeOffset);             // Length (12 bytes follow)
      currentBuf.writeUInt32LE(0, writeOffset + 4);          // CIE Pointer (0 = CIE 0 at start)
      currentBuf.writeUInt32LE(gap.start, writeOffset + 8);  // Initial PC
      currentBuf.writeUInt32LE(gap.size, writeOffset + 12);  // Address Range

      writeOffset += 16;
      injectedCount++;
      modified = true;
      this.output.appendLine(`[GDB Debug] Injected 32-bit DWARF FDE for unmapped code range [0x${gap.start.toString(16)} - 0x${gap.end.toString(16)}] (${gap.size} bytes).`);
    }

    if (injectedCount > 0) {
      // Update VirtualSize in section header
      currentBuf.writeUInt32LE(debugFrameSec.virtualSize + (injectedCount * 16), debugFrameSec.headerOffset + 8);
    }

    if (modified) {
      fs.writeFileSync(executablePath, currentBuf);
      if (injectedCount > 0) {
        this.output.appendLine(`[GDB Debug] Injected ${injectedCount} 32-bit DWARF runtime unwinding FDE(s) into ${path.basename(executablePath)}.`);
      }
    }
  }

  /**
   * Disassembles main to find its return address (the 'ret' instruction),
   * which serves as the precise exit breakpoint trap for resource leak detection.
   */
  async findMainReturnAddress(executablePath: string, gdbPath?: string): Promise<string | undefined> {
    const resolvedGdb = gdbPath ?? await this.findGdb();
    if (!resolvedGdb || !fs.existsSync(executablePath)) {
      return undefined;
    }

    try {
      const res = cp.spawnSync(resolvedGdb, ['-batch', '-ex', 'disassemble main', executablePath], {
        windowsHide: true,
        encoding: 'utf8',
        timeout: 4000
      });
      if (res.status === 0 && res.stdout) {
        const lines = res.stdout.split(/\r?\n/);
        for (let i = lines.length - 1; i >= 0; i--) {
          const line = lines[i];
          if (line.includes('ret')) {
            const clean = line.replace('=>', '').trim();
            const parts = clean.split(':');
            if (parts.length > 0) {
              const addr = parts[0].trim().split(/\s+/)[0];
              if (addr && addr.startsWith('0x')) {
                return addr;
              }
            }
          }
        }
      }
    } catch {
      // Ignore
    }
    return undefined;
  }

  private findExecutableInPath(exeName: string): string | undefined {
    try {
      const res = cp.spawnSync('where.exe', [exeName], { windowsHide: true, encoding: 'utf8' });
      if (res.status === 0 && res.stdout) {
        const firstLine = res.stdout.split(/\r?\n/)[0]?.trim();
        if (firstLine && fs.existsSync(firstLine)) {
          return firstLine;
        }
      }
    } catch {
      // Ignore
    }
    return undefined;
  }

  private searchWinGetDir(packagesDir: string, exeName: string, want64: boolean): string | undefined {
    if (!fs.existsSync(packagesDir)) return undefined;
    try {
      const entries = fs.readdirSync(packagesDir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const lower = entry.name.toLowerCase();
        if (lower.includes('winlibs') || lower.includes('mingw')) {
          if (!want64) {
            const candidate32 = path.join(packagesDir, entry.name, 'mingw32', 'bin', exeName);
            if (fs.existsSync(candidate32)) return candidate32;
          } else {
            const candidate64 = path.join(packagesDir, entry.name, 'mingw64', 'bin', exeName);
            if (fs.existsSync(candidate64)) return candidate64;
          }
        }
      }
    } catch {
      // Ignore
    }
    return undefined;
  }
}
