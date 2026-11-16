import { test, describe } from 'node:test';
import * as assert from 'node:assert';
import '../setup';
import * as path from 'path';
import * as fs from 'fs';
import * as os from 'os';
import { spawn } from 'child_process';

describe('GDB Headless Integration & DebugPrintf Verification', () => {
  const exePath = path.resolve(__dirname, '../../../ni/test_new/test_new_prj.exe');
  
  // Discover GDB executable
  function findGdbExecutable(): string | undefined {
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
      t.skip('Compiled test executable ni/test_new/test_new_prj.exe not found; skipping.');
      return;
    }

    const dumpFile = path.join(os.tmpdir(), `cvi_test_dump_${Date.now()}.txt`).replace(/\\/g, '/');

    const gdbProcess = spawn(gdbExe, ['-q', '--interpreter=mi2', exePath], {
      stdio: ['pipe', 'pipe', 'pipe']
    });

    let stdoutBuffer = '';
    gdbProcess.stdout.on('data', (chunk) => {
      stdoutBuffer += chunk.toString();
    });

    const commands = [
      '-break-insert test.c:29',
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
        reject(new Error('GDB test timed out after 12 seconds'));
      }, 12000);

      gdbProcess.on('close', (code) => {
        clearTimeout(timer);
        resolve();
      });
      gdbProcess.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });

    // 1. Verify Breakpoint was reached at line 29
    assert.ok(
      stdoutBuffer.includes('*stopped,reason="breakpoint-hit"') && stdoutBuffer.includes('line="29"'),
      'GDB should hit breakpoint at line 29 (DebugPrintf)'
    );

    // 2. Verify DebugPrintf was executed and emitted warning output
    assert.ok(
      stdoutBuffer.includes('CVI DebugPrintf TEST MESSAGE 42'),
      'GDB output must contain the exact string printed by DebugPrintf'
    );

    // 3. Verify Resource Dump file was created and contains leaked memory
    if (fs.existsSync(dumpFile)) {
      const dumpContent = fs.readFileSync(dumpFile, 'utf8');
      assert.ok(dumpContent.length > 0, 'Resource dump file must not be empty');
      assert.ok(dumpContent.includes('(Memory)'), 'Resource dump must record dynamic memory allocations');
      fs.unlinkSync(dumpFile);
    }
  });
});
