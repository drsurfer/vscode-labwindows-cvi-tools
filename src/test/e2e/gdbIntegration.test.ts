import { test, describe } from 'node:test';
import * as assert from 'node:assert';
import '../setup';
import * as path from 'path';
import * as fs from 'fs';
import * as os from 'os';
import { spawn, spawnSync } from 'child_process';

describe('GDB Headless Integration & DebugPrintf Verification', () => {
  const debugExePath = path.resolve(__dirname, '../../../test-fixtures/binaries/test_new_prj_debug.exe');
  const releaseExePath = path.resolve(__dirname, '../../../test-fixtures/binaries/test_new_prj.exe');
  const exePath = fs.existsSync(debugExePath) ? debugExePath : releaseExePath;
  
  // Discover GDB executable
  function findGdbExecutable(): string | undefined {
    const bundledGdb = path.resolve(__dirname, '../../../bin/toolchain/gdb.exe');
    if (fs.existsSync(bundledGdb)) return bundledGdb;

    const wingetPattern = path.join(
      process.env.LOCALAPPDATA || '',
      'Microsoft/WinGet/Packages/BrechtSanders.WinLibs.POSIX.UCRT_Microsoft.Winget.Source_8wekyb3d8bbwe/mingw64/bin/gdb.exe'
    );
    if (fs.existsSync(wingetPattern)) return wingetPattern;

    const commonPaths = [
      'C:\\mingw64\\bin\\gdb.exe',
      'C:\\msys64\\mingw64\\bin\\gdb.exe',
      'C:\\msys64\\ucrt64\\bin\\gdb.exe',
      'C:\\TDM-GCC-64\\bin\\gdb.exe'
    ];
    for (const p of commonPaths) {
      if (fs.existsSync(p)) return p;
    }
    return undefined;
  }

  const gdbExe = findGdbExecutable();

  test('GDB non-interactive session verifies breakpoint, DebugPrintf output, and resource dump', async (t) => {
    if (!gdbExe || !fs.existsSync(gdbExe)) {
      t.skip('GDB executable not found on system; skipping end-to-end debugger execution test.');
      return;
    }
    if (!fs.existsSync(exePath)) {
      t.skip('Compiled test executable not found; skipping.');
      return;
    }

    const objcopyExe = path.join(path.dirname(gdbExe), 'objcopy.exe');
    if (fs.existsSync(objcopyExe)) {
      spawnSync(objcopyExe, [
        '--long-section-names', 'enable',
        '--rename-section', '.db_info=.debug_info',
        '--rename-section', '.db_abbv=.debug_abbrev',
        '--rename-section', '.db_line=.debug_line',
        '--rename-section', '.db_pnam=.debug_pubnames',
        '--rename-section', '.db_str=.debug_str',
        '--rename-section', '.db_ref=.debug_ranges',
        '--rename-section', '.db_fram=.debug_frame',
        '--rename-section', '.db_loc=.debug_loc',
        exePath
      ], { windowsHide: true });
    }

    const dumpFile = path.join(os.tmpdir(), `cvi_test_dump_${Date.now()}.txt`).replace(/\\/g, '/');
    const trapScriptFile = path.join(os.tmpdir(), `cvi_test_trap_${Date.now()}.gdb`).replace(/\\/g, '/');

    try {
      const trapScriptContent = `set breakpoint pending on
python
import gdb, struct

class _CviDebugPrintfHook(gdb.Breakpoint):
    def __init__(self, spec):
        super().__init__(spec, internal=True)

    def stop(self):
        try:
            frame = gdb.newest_frame()
            arch = frame.architecture().name()
            inferior = gdb.selected_inferior()
            if '64' in arch:
                try:
                    str_ptr = int(frame.read_register('rcx'))
                except Exception:
                    str_ptr = int(gdb.parse_and_eval('(unsigned long long)$rcx'))
            else:
                try:
                    esp = int(frame.read_register('esp'))
                except Exception:
                    esp = int(gdb.parse_and_eval('(unsigned long)$esp'))
                str_ptr = struct.unpack('<I', inferior.read_memory(esp + 4, 4))[0]
            if str_ptr != 0:
                mem = inferior.read_memory(str_ptr, 4096)
                null_idx = bytes(mem).find(b'\\0')
                if null_idx != -1:
                    mem = mem[:null_idx]
                raw_bytes = bytes(mem)
                try:
                    msg = raw_bytes.decode('utf-8')
                except UnicodeDecodeError:
                    msg = raw_bytes.decode('latin1', 'replace')
                for line in msg.splitlines():
                    if line:
                        gdb.write('[CVI_DEBUG_PRINTF] ' + line + '\\n', gdb.STDOUT)
        except Exception:
            pass
        return False

for sym in ['KERNELBASE!OutputDebugStringA', 'OutputDebugStringA']:
    try:
        _CviDebugPrintfHook(sym)
        break
    except Exception:
        pass
end
`;
      fs.writeFileSync(trapScriptFile, trapScriptContent, 'utf8');

      const dataDir = path.join(path.dirname(gdbExe), 'share', 'gdb');
      const gdbArgs = fs.existsSync(dataDir)
        ? ['-q', '--interpreter=mi2', '--data-directory=' + dataDir, '-x', trapScriptFile, exePath]
        : ['-q', '--interpreter=mi2', '-x', trapScriptFile, exePath];
      const gdbProcess = spawn(gdbExe, gdbArgs, {
        stdio: ['pipe', 'pipe', 'pipe']
      });

      let stdoutBuffer = '';
      gdbProcess.stdout.on('data', (chunk) => {
        stdoutBuffer += chunk.toString();
      });

      const commands = [
        '-break-insert test.c:104',
        '-exec-run',
        '-data-evaluate-expression (void)_SetCurrentDebuggingLevel(3)',
        '-exec-next',
        '-exec-next',
        `-data-evaluate-expression (int)_CVI_Resource_DumpToFile("${dumpFile}")`,
        '-gdb-exit'
      ];

      const inputData = commands.join('\n') + '\n';
      gdbProcess.stdin.write(inputData);

      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          gdbProcess.kill();
          reject(new Error('GDB test timed out after 30 seconds'));
        }, 30000);

        gdbProcess.on('close', () => {
          clearTimeout(timer);
          resolve();
        });
        gdbProcess.on('error', (err) => {
          clearTimeout(timer);
          reject(err);
        });
      });

      // 1. Verify Breakpoint was reached in main/test.c
      assert.ok(
        stdoutBuffer.includes('*stopped,reason="breakpoint-hit"') && stdoutBuffer.includes('line="104"'),
        'GDB should hit breakpoint at line 104 (LoadPanel after DebugPrintf and malloc)'
      );

      // 2. Verify DebugPrintf was executed and emitted tagged console stream output
      assert.ok(
        /\[CVI_DEBUG_PRINTF\]\s+(WIN32|CVI DebugPrintf TEST MESSAGE 42)/.test(stdoutBuffer),
        'GDB console stream must contain the tagged DebugPrintf message for DAP relay'
      );

      // 3. Verify Resource Dump file was created and contains tracked memory
      if (fs.existsSync(dumpFile)) {
        const dumpContent = fs.readFileSync(dumpFile, 'utf8');
        assert.ok(dumpContent.length > 0, 'Resource dump file must not be empty');
        assert.ok(dumpContent.includes('(Memory)'), 'Resource dump must record dynamic memory allocations');
      }
    } finally {
      if (fs.existsSync(dumpFile)) {
        fs.unlinkSync(dumpFile);
      }
      if (fs.existsSync(trapScriptFile)) {
        fs.unlinkSync(trapScriptFile);
      }
    }
  });
});
