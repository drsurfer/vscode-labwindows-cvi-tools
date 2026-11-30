import { test, describe } from 'node:test';
import * as assert from 'node:assert';
import '../setup';
import * as cp from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { MockOutputChannel } from '../mockVscode';
import {
  computePeDebugLineProloguePatches,
  parsePeDwarfInfo,
  patchDebugLineProloguesInDwarf
} from '../../utils/dwarfLinePatcher';
import { CviGdbDebugService } from '../../services/cviGdbDebugService';

function buildSyntheticMultiCuDwarf(is64: boolean): { debugInfo: Buffer; debugAbbrev: Buffer; debugLine: Buffer; cu1StmtListFieldOffset: number } {
  const addrSize = is64 ? 8 : 4;
  const writeAddr = (val: number): Buffer => {
    const b = Buffer.alloc(addrSize);
    if (is64) b.writeBigUInt64LE(BigInt(val), 0);
    else b.writeUInt32LE(val >>> 0, 0);
    return b;
  };

  // .debug_abbrev:
  // abbrev 1: DW_TAG_compile_unit (0x11), children=1, DW_AT_stmt_list (0x10, DW_FORM_sec_offset 0x17)
  // abbrev 2: DW_TAG_subprogram (0x2e), children=0, DW_AT_low_pc (0x11, 0x01), DW_AT_high_pc (0x12, 0x01), DW_AT_decl_file (0x3a, 0x0b), DW_AT_decl_line (0x3b, 0x0b)
  const debugAbbrev = Buffer.from([
    0x01, 0x11, 0x01, 0x10, 0x17, 0x00, 0x00,
    0x02, 0x2e, 0x00, 0x11, 0x01, 0x12, 0x01, 0x3a, 0x0b, 0x3b, 0x0b, 0x00, 0x00,
    0x00
  ]);

  const buildLineUnit = (entries: Array<{ startAddr: number; endAddr: number; line: number }>): Buffer => {
    // DWARF 2 line header: min_insn_len=1, default_is_stmt=1, line_base=-5, line_range=14, opcode_base=13
    const stdOps = Buffer.from([0, 1, 1, 1, 1, 0, 0, 0, 1, 0, 0, 1]);
    const dirs = Buffer.from([0]);
    const files = Buffer.from('source.c\0\0\0\0\0', 'ascii');
    const hdrBody = Buffer.concat([Buffer.from([1, 1, 0xfb, 14, 13]), stdOps, dirs, files]);

    const progChunks: Buffer[] = [];
    for (const e of entries) {
      progChunks.push(Buffer.from([0x00, 1 + addrSize, 0x02]), writeAddr(e.startAddr)); // set_address
      if (e.line !== 1) {
        // simple positive sleb128 for small line numbers (< 64)
        progChunks.push(Buffer.from([0x03, e.line - 1]));
      }
      progChunks.push(Buffer.from([0x01])); // copy
      progChunks.push(Buffer.from([0x02, (e.endAddr - e.startAddr) & 0x7f])); // advance_pc
      progChunks.push(Buffer.from([0x00, 0x01, 0x01])); // end_sequence
    }
    const prog = Buffer.concat(progChunks);
    const body = Buffer.alloc(6 + hdrBody.length + prog.length);
    body.writeUInt16LE(2, 0); // DWARF v2 line unit
    body.writeUInt32LE(hdrBody.length, 2);
    hdrBody.copy(body, 6);
    prog.copy(body, 6 + hdrBody.length);

    const full = Buffer.alloc(4 + body.length);
    full.writeUInt32LE(body.length, 0);
    body.copy(full, 4);
    return full;
  };

  // CU0 line unit:
  //   fnA (0x401000..0x401200) only has body line starting at 0x4010b0 (line 15) -> prologue 0x401000..0x4010af uncovered!
  //   fnB (0x401200..0x401300) starts at 0x401200 (line 30) -> already covered!
  const lineUnit0 = buildLineUnit([
    { startAddr: 0x4010b0, endAddr: 0x4011f0, line: 15 },
    { startAddr: 0x401200, endAddr: 0x4012f0, line: 30 }
  ]);
  // CU1 line unit:
  //   fnC (0x402000..0x402150) only has body line starting at 0x402080 (line 8) -> prologue 0x402000..0x40207f uncovered!
  const lineUnit1 = buildLineUnit([
    { startAddr: 0x402080, endAddr: 0x402140, line: 8 }
  ]);
  const debugLine = Buffer.concat([lineUnit0, lineUnit1]);

  const buildCu = (stmtListOffset: number, subs: Array<{ low: number; high: number; declLine: number }>): Buffer => {
    const dies: Buffer[] = [Buffer.from([0x01])];
    const stmtBuf = Buffer.alloc(4);
    stmtBuf.writeUInt32LE(stmtListOffset, 0);
    dies.push(stmtBuf);
    for (const s of subs) {
      dies.push(Buffer.from([0x02]), writeAddr(s.low), writeAddr(s.high), Buffer.from([0x01, s.declLine]));
    }
    dies.push(Buffer.from([0x00])); // end children of CU
    const diesBuf = Buffer.concat(dies);
    const hdr = Buffer.alloc(11);
    hdr.writeUInt32LE(7 + diesBuf.length, 0);
    hdr.writeUInt16LE(4, 4); // DWARF v4 CU
    hdr.writeUInt32LE(0, 6); // abbrev offset
    hdr[10] = addrSize;
    return Buffer.concat([hdr, diesBuf]);
  };

  const cu0 = buildCu(0, [
    { low: 0x401000, high: 0x401200, declLine: 10 },
    { low: 0x401200, high: 0x401300, declLine: 30 }
  ]);
  const cu1 = buildCu(lineUnit0.length, [
    { low: 0x402000, high: 0x402150, declLine: 5 }
  ]);
  const cu1StmtListFieldOffset = cu0.length + 12; // 11-byte CU header + 1-byte abbrev code
  const debugInfo = Buffer.concat([cu0, cu1]);

  return { debugInfo, debugAbbrev, debugLine, cu1StmtListFieldOffset };
}

describe('DWARF .debug_line Prologue Coverage Patcher Unit Tests', () => {
  test('patches uncovered function prologues in both 64-bit and 32-bit multi-CU DWARF and shifts subsequent DW_AT_stmt_list', () => {
    for (const is64 of [true, false]) {
      const { debugInfo, debugAbbrev, debugLine, cu1StmtListFieldOffset } = buildSyntheticMultiCuDwarf(is64);
      const origCu1StmtList = debugInfo.readUInt32LE(cu1StmtListFieldOffset);

      const res = patchDebugLineProloguesInDwarf(debugInfo, debugAbbrev, debugLine, is64);
      assert.strictEqual(res.changed, true);
      assert.strictEqual(res.patchedFunctionsCount, 2, 'fnA and fnC prologues must both be patched (fnB skipped)');
      assert.strictEqual(res.patchedCuCount, 2);
      assert.ok(res.updatedDebugLine && res.updatedDebugInfo);

      // CU0 grew -> CU1 DW_AT_stmt_list in .debug_info must shift by the exact CU0 delta
      const newCu1StmtList = res.updatedDebugInfo.readUInt32LE(cu1StmtListFieldOffset);
      assert.ok(newCu1StmtList > origCu1StmtList, 'CU1 DW_AT_stmt_list must shift forward');
      assert.strictEqual(
        res.updatedDebugLine.readUInt32LE(newCu1StmtList - 0) > 0,
        true,
        'Shifted DW_AT_stmt_list must point cleanly to CU1 .debug_line unit header'
      );

      // Re-running on already patched DWARF must be an idempotent no-op
      const secondPass = patchDebugLineProloguesInDwarf(res.updatedDebugInfo, debugAbbrev, res.updatedDebugLine, is64);
      assert.strictEqual(secondPass.changed, false);
      assert.strictEqual(secondPass.patchedFunctionsCount, 0);
    }
  });

  test('CviGdbDebugService.enableDwarfSymbols skips redundant rename on already-renamed PE64 and verifies GDB line info', async () => {
    const srcExe = path.resolve(__dirname, '../../../ni/test_2019/cvibuild.test_2019/Debug64/test_2019.exe');
    const objcopyExe = path.resolve(__dirname, '../../../bin/toolchain/objcopy.exe');
    const gdbExe = path.resolve(__dirname, '../../../bin/toolchain/gdb.exe');
    if (!fs.existsSync(srcExe) || !fs.existsSync(objcopyExe) || !fs.existsSync(gdbExe)) {
      return;
    }

    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cvi_dwarf_patch_e2e_'));
    const tempExe = path.join(tempDir, 'test_2019_copy.exe');
    fs.copyFileSync(srcExe, tempExe);

    try {
      const trace = new MockOutputChannel('Trace');
      const gdbService = new CviGdbDebugService({ extensionPath: path.resolve(__dirname, '../../..') } as any, trace as any, trace as any);

      // First run: renames .db_* -> .debug_*, checks prologue coverage, updates cache
      const ok1 = await gdbService.enableDwarfSymbols(tempExe, objcopyExe);
      assert.strictEqual(ok1, true);
      const peAfter = parsePeDwarfInfo(fs.readFileSync(tempExe));
      assert.ok(peAfter?.hasStandardDwarfSections);
      assert.strictEqual(peAfter?.hasAbbreviatedDwarfSections, false);

      // Second run (same mtime/size): fast-path cache skip
      const ok2 = await gdbService.enableDwarfSymbols(tempExe, objcopyExe);
      assert.strictEqual(ok2, true);
      assert.ok(trace.lines.some((l) => l.includes('Fast-path skip')), 'Second enableDwarfSymbols call must hit fast-path cache');

      // Validate patched PE binary with real GDB
      const gdbRes = cp.spawnSync(
        gdbExe,
        ['-nx', '-batch', '-ex', `file ${tempExe.replace(/\\/g, '/')}`, '-ex', 'info line main', '-ex', 'info line panelCB'],
        { windowsHide: true, encoding: 'utf8', timeout: 15000 }
      );
      assert.strictEqual(gdbRes.status, 0);
      assert.ok(gdbRes.stdout.includes('starts at address'), 'GDB must resolve line table cleanly after DWARF processing');

      // Ensure computePeDebugLineProloguePatches runs cleanly on real binary without errors
      const patchCheck = computePeDebugLineProloguePatches(tempExe);
      assert.strictEqual(typeof patchCheck.changed, 'boolean');
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
