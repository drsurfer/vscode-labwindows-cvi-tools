import * as fs from 'fs';

export interface PeSectionSlice {
  name: string;
  virtualSize: number;
  virtualAddress: number;
  sizeOfRawData: number;
  pointerToRawData: number;
  data: Buffer;
}

export interface ParsedPeDwarfInfo {
  is64Bit: boolean;
  sections: Map<string, PeSectionSlice>;
  hasAbbreviatedDwarfSections: boolean;
  hasStandardDwarfSections: boolean;
}

export interface DbgLinePatchResult {
  changed: boolean;
  patchedFunctionsCount: number;
  patchedCuCount: number;
  updatedDebugLine?: Buffer;
  updatedDebugInfo?: Buffer;
}

interface AbbrevAttr {
  name: number;
  form: number;
}

interface AbbrevDef {
  code: number;
  tag: number;
  hasChildren: boolean;
  attrs: AbbrevAttr[];
}

interface SubprogramRange {
  lowPc: bigint;
  highPc: bigint;
  declFile: number;
  declLine: number;
}

interface CompileUnitRecord {
  version: number;
  addressSize: number;
  stmtListOffset: number;
  stmtListFieldOffset: number;
  subprograms: SubprogramRange[];
}

interface LineRow {
  address: bigint;
  file: number;
  line: number;
  isEndSequence: boolean;
}

interface DebugLineUnit {
  offset: number;
  unitLength: number;
  unitEnd: number;
  version: number;
  minInsnLen: number;
  defaultIsStmt: number;
  fileCount: number;
  endedWithEndSequence: boolean;
  rows: LineRow[];
}

function readUleb128(buf: Buffer, pos: number): { value: number; nextPos: number } {
  let value = 0;
  let shift = 0;
  while (pos < buf.length) {
    const byte = buf[pos++];
    value += (byte & 0x7f) * (2 ** shift);
    if ((byte & 0x80) === 0) {
      return { value, nextPos: pos };
    }
    shift += 7;
  }
  return { value, nextPos: pos };
}

function readSleb128(buf: Buffer, pos: number): { value: number; nextPos: number } {
  let value = 0;
  let shift = 0;
  let byte = 0;
  while (pos < buf.length) {
    byte = buf[pos++];
    value |= (byte & 0x7f) << shift;
    shift += 7;
    if ((byte & 0x80) === 0) {
      break;
    }
  }
  if (shift < 32 && (byte & 0x40) !== 0) {
    value |= -(1 << shift);
  }
  return { value, nextPos: pos };
}

function encodeUleb128(value: number): number[] {
  const out: number[] = [];
  let v = value >>> 0;
  do {
    let byte = v & 0x7f;
    v >>>= 7;
    if (v !== 0) {
      byte |= 0x80;
    }
    out.push(byte);
  } while (v !== 0);
  return out;
}

function encodeSleb128(value: number): number[] {
  const out: number[] = [];
  let v = value | 0;
  let more = true;
  while (more) {
    const byte = v & 0x7f;
    v >>= 7;
    const signBit = (byte & 0x40) !== 0;
    if ((v === 0 && !signBit) || (v === -1 && signBit)) {
      more = false;
      out.push(byte);
    } else {
      out.push(byte | 0x80);
    }
  }
  return out;
}

function readAddress(buf: Buffer, pos: number, addrSize: number): bigint {
  if (addrSize === 8) {
    return buf.readBigUInt64LE(pos);
  }
  return BigInt(buf.readUInt32LE(pos));
}

function encodeAddress(addr: bigint, addrSize: number): Buffer {
  const out = Buffer.alloc(addrSize);
  if (addrSize === 8) {
    out.writeBigUInt64LE(addr, 0);
  } else {
    out.writeUInt32LE(Number(addr & 0xffffffffn), 0);
  }
  return out;
}

function skipCString(buf: Buffer, pos: number): number {
  while (pos < buf.length && buf[pos] !== 0) {
    pos++;
  }
  return Math.min(buf.length, pos + 1);
}

/**
 * Reads PE section headers and slices any DWARF debug sections present in the binary.
 */
export function parsePeDwarfInfo(buf: Buffer): ParsedPeDwarfInfo | undefined {
  if (buf.length < 0x40 || buf.readUInt16LE(0) !== 0x5a4d) {
    return undefined;
  }
  const peOffset = buf.readUInt32LE(0x3c);
  if (peOffset + 24 > buf.length || buf.readUInt32LE(peOffset) !== 0x00004550) {
    return undefined;
  }

  const machine = buf.readUInt16LE(peOffset + 4);
  const numSections = buf.readUInt16LE(peOffset + 6);
  const symTabOff = buf.readUInt32LE(peOffset + 12);
  const numSyms = buf.readUInt32LE(peOffset + 16);
  const optHdrSize = buf.readUInt16LE(peOffset + 20);
  const secHdrStart = peOffset + 24 + optHdrSize;
  if (secHdrStart + numSections * 40 > buf.length) {
    return undefined;
  }

  const strTabOff = symTabOff > 0 ? symTabOff + numSyms * 18 : 0;
  const resolveName = (shOffset: number): string => {
    const raw = buf.toString('ascii', shOffset, shOffset + 8).replace(/\0+$/, '');
    if (raw.startsWith('/') && strTabOff > 0) {
      const off = parseInt(raw.substring(1), 10);
      if (!Number.isNaN(off) && strTabOff + off < buf.length) {
        let end = strTabOff + off;
        while (end < buf.length && buf[end] !== 0) {
          end++;
        }
        return buf.toString('ascii', strTabOff + off, end);
      }
    }
    return raw;
  };

  const sections = new Map<string, PeSectionSlice>();
  for (let i = 0; i < numSections; i++) {
    const sh = secHdrStart + i * 40;
    const name = resolveName(sh);
    const virtualSize = buf.readUInt32LE(sh + 8);
    const virtualAddress = buf.readUInt32LE(sh + 12);
    const sizeOfRawData = buf.readUInt32LE(sh + 16);
    const pointerToRawData = buf.readUInt32LE(sh + 20);
    const sliceLen = virtualSize > 0 ? Math.min(virtualSize, sizeOfRawData || virtualSize) : sizeOfRawData;
    const data = pointerToRawData > 0 && pointerToRawData + sliceLen <= buf.length
      ? buf.subarray(pointerToRawData, pointerToRawData + sliceLen)
      : Buffer.alloc(0);

    sections.set(name.toLowerCase(), {
      name,
      virtualSize,
      virtualAddress,
      sizeOfRawData,
      pointerToRawData,
      data
    });
  }

  const hasAbbreviatedDwarfSections = sections.has('.db_info') || sections.has('.db_line');
  const hasStandardDwarfSections = sections.has('.debug_info') && sections.has('.debug_line');

  return {
    is64Bit: machine === 0x8664,
    sections,
    hasAbbreviatedDwarfSections,
    hasStandardDwarfSections
  };
}

function parseAbbrevTableAt(debugAbbrev: Buffer, offset: number): Map<number, AbbrevDef> {
  const map = new Map<number, AbbrevDef>();
  let pos = offset;
  while (pos < debugAbbrev.length) {
    const codeRes = readUleb128(debugAbbrev, pos);
    pos = codeRes.nextPos;
    if (codeRes.value === 0) {
      break;
    }
    const tagRes = readUleb128(debugAbbrev, pos);
    pos = tagRes.nextPos;
    if (pos >= debugAbbrev.length) {
      break;
    }
    const hasChildren = debugAbbrev[pos++] !== 0;
    const attrs: AbbrevAttr[] = [];
    while (pos < debugAbbrev.length) {
      const nameRes = readUleb128(debugAbbrev, pos);
      pos = nameRes.nextPos;
      const formRes = readUleb128(debugAbbrev, pos);
      pos = formRes.nextPos;
      if (nameRes.value === 0 && formRes.value === 0) {
        break;
      }
      attrs.push({ name: nameRes.value, form: formRes.value });
    }
    map.set(codeRes.value, { code: codeRes.value, tag: tagRes.value, hasChildren, attrs });
  }
  return map;
}

function readAttrValue(
  buf: Buffer,
  pos: number,
  form: number,
  addrSize: number,
  cuVersion: number
): { numVal?: number; bigVal?: bigint; actualForm: number; valueOffset: number; nextPos: number; supported: boolean } {
  let actualForm = form;
  if (actualForm === 0x16 /* DW_FORM_indirect */) {
    const indirect = readUleb128(buf, pos);
    actualForm = indirect.value;
    pos = indirect.nextPos;
  }

  const valueOffset = pos;
  switch (actualForm) {
    case 0x01: // DW_FORM_addr
      return pos + addrSize <= buf.length
        ? { bigVal: readAddress(buf, pos, addrSize), actualForm, valueOffset, nextPos: pos + addrSize, supported: true }
        : { actualForm, valueOffset, nextPos: buf.length, supported: false };
    case 0x03: // DW_FORM_block2
      return pos + 2 <= buf.length
        ? { actualForm, valueOffset, nextPos: pos + 2 + buf.readUInt16LE(pos), supported: true }
        : { actualForm, valueOffset, nextPos: buf.length, supported: false };
    case 0x04: // DW_FORM_block4
      return pos + 4 <= buf.length
        ? { actualForm, valueOffset, nextPos: pos + 4 + buf.readUInt32LE(pos), supported: true }
        : { actualForm, valueOffset, nextPos: buf.length, supported: false };
    case 0x05: // DW_FORM_data2
    case 0x12: // DW_FORM_ref2
      return pos + 2 <= buf.length
        ? { numVal: buf.readUInt16LE(pos), actualForm, valueOffset, nextPos: pos + 2, supported: true }
        : { actualForm, valueOffset, nextPos: buf.length, supported: false };
    case 0x06: // DW_FORM_data4
    case 0x0e: // DW_FORM_strp
    case 0x13: // DW_FORM_ref4
    case 0x17: // DW_FORM_sec_offset
      return pos + 4 <= buf.length
        ? { numVal: buf.readUInt32LE(pos), actualForm, valueOffset, nextPos: pos + 4, supported: true }
        : { actualForm, valueOffset, nextPos: buf.length, supported: false };
    case 0x07: // DW_FORM_data8
    case 0x14: // DW_FORM_ref8
    case 0x20: // DW_FORM_ref_sig8
      return pos + 8 <= buf.length
        ? { bigVal: buf.readBigUInt64LE(pos), actualForm, valueOffset, nextPos: pos + 8, supported: true }
        : { actualForm, valueOffset, nextPos: buf.length, supported: false };
    case 0x08: // DW_FORM_string
      return { actualForm, valueOffset, nextPos: skipCString(buf, pos), supported: true };
    case 0x09: // DW_FORM_block
    case 0x18: { // DW_FORM_exprloc
      const lenRes = readUleb128(buf, pos);
      return { actualForm, valueOffset, nextPos: lenRes.nextPos + lenRes.value, supported: true };
    }
    case 0x0a: // DW_FORM_block1
      return pos + 1 <= buf.length
        ? { actualForm, valueOffset, nextPos: pos + 1 + buf[pos], supported: true }
        : { actualForm, valueOffset, nextPos: buf.length, supported: false };
    case 0x0b: // DW_FORM_data1
    case 0x0c: // DW_FORM_flag
    case 0x11: // DW_FORM_ref1
      return pos + 1 <= buf.length
        ? { numVal: buf[pos], actualForm, valueOffset, nextPos: pos + 1, supported: true }
        : { actualForm, valueOffset, nextPos: buf.length, supported: false };
    case 0x0d: { // DW_FORM_sdata
      const res = readSleb128(buf, pos);
      return { numVal: res.value, actualForm, valueOffset, nextPos: res.nextPos, supported: true };
    }
    case 0x0f: // DW_FORM_udata
    case 0x15: { // DW_FORM_ref_udata
      const res = readUleb128(buf, pos);
      return { numVal: res.value, actualForm, valueOffset, nextPos: res.nextPos, supported: true };
    }
    case 0x10: { // DW_FORM_ref_addr
      const size = cuVersion === 2 ? addrSize : 4;
      return pos + size <= buf.length
        ? { actualForm, valueOffset, nextPos: pos + size, supported: true }
        : { actualForm, valueOffset, nextPos: buf.length, supported: false };
    }
    case 0x19: // DW_FORM_flag_present
      return { numVal: 1, actualForm, valueOffset, nextPos: pos, supported: true };
    default:
      return { actualForm, valueOffset, nextPos: buf.length, supported: false };
  }
}

function parseCompileUnitsAndSubprograms(debugInfo: Buffer, debugAbbrev: Buffer): CompileUnitRecord[] {
  const cus: CompileUnitRecord[] = [];
  const abbrevCache = new Map<number, Map<number, AbbrevDef>>();

  let pos = 0;
  while (pos + 11 <= debugInfo.length) {
    const unitLength = debugInfo.readUInt32LE(pos);
    if (unitLength === 0 || unitLength === 0xffffffff || pos + 4 + unitLength > debugInfo.length) {
      break;
    }
    const cuEnd = pos + 4 + unitLength;
    const version = debugInfo.readUInt16LE(pos + 4);
    const abbrevOffset = debugInfo.readUInt32LE(pos + 6);
    const addrSize = debugInfo[pos + 10];
    if (addrSize !== 4 && addrSize !== 8) {
      pos = cuEnd;
      continue;
    }

    let abbrevs = abbrevCache.get(abbrevOffset);
    if (!abbrevs) {
      abbrevs = parseAbbrevTableAt(debugAbbrev, abbrevOffset);
      abbrevCache.set(abbrevOffset, abbrevs);
    }

    let cur = pos + 11;
    let cuRecord: CompileUnitRecord | undefined;

    while (cur < cuEnd) {
      const codeRes = readUleb128(debugInfo, cur);
      cur = codeRes.nextPos;
      if (codeRes.value === 0) {
        continue;
      }
      const def = abbrevs.get(codeRes.value);
      if (!def) {
        break;
      }

      let stmtListOffset = -1;
      let stmtListFieldOffset = -1;
      let lowPc = 0n;
      let highPc = 0n;
      let highPcVal: bigint | undefined;
      let highPcIsAddr = false;
      let declFile = 0;
      let declLine = 0;
      let parseOk = true;

      for (const attr of def.attrs) {
        const val = readAttrValue(debugInfo, cur, attr.form, addrSize, version);
        if (!val.supported) {
          parseOk = false;
          break;
        }
        cur = val.nextPos;

        if (def.tag === 0x11 /* DW_TAG_compile_unit */ && attr.name === 0x10 /* DW_AT_stmt_list */) {
          if (val.numVal !== undefined && (val.actualForm === 0x17 || val.actualForm === 0x06)) {
            stmtListOffset = val.numVal;
            stmtListFieldOffset = val.valueOffset;
          }
        } else if (def.tag === 0x2e /* DW_TAG_subprogram */) {
          if (attr.name === 0x11 /* DW_AT_low_pc */ && val.bigVal !== undefined) {
            lowPc = val.bigVal;
          } else if (attr.name === 0x12 /* DW_AT_high_pc */) {
            highPcIsAddr = val.actualForm === 0x01;
            highPcVal = val.bigVal ?? (val.numVal !== undefined ? BigInt(val.numVal) : undefined);
          } else if (attr.name === 0x3a /* DW_AT_decl_file */ && val.numVal !== undefined) {
            declFile = val.numVal;
          } else if (attr.name === 0x3b /* DW_AT_decl_line */ && val.numVal !== undefined) {
            declLine = val.numVal;
          }
        }
      }

      if (!parseOk) {
        break;
      }

      if (def.tag === 0x11 && !cuRecord) {
        cuRecord = {
          version,
          addressSize: addrSize,
          stmtListOffset,
          stmtListFieldOffset,
          subprograms: []
        };
      } else if (def.tag === 0x2e && cuRecord && lowPc > 0n && highPcVal !== undefined) {
        highPc = highPcIsAddr ? highPcVal : lowPc + highPcVal;
        if (highPc > lowPc) {
          cuRecord.subprograms.push({ lowPc, highPc, declFile, declLine });
        }
      }
    }

    if (cuRecord && cuRecord.stmtListOffset >= 0) {
      cus.push(cuRecord);
    }
    pos = cuEnd;
  }

  return cus;
}

function parseDebugLineUnits(debugLine: Buffer, fallbackAddrSize: number): DebugLineUnit[] {
  const units: DebugLineUnit[] = [];
  let pos = 0;

  while (pos + 10 <= debugLine.length) {
    const unitLength = debugLine.readUInt32LE(pos);
    if (unitLength === 0 || unitLength === 0xffffffff || pos + 4 + unitLength > debugLine.length) {
      break;
    }
    const unitEnd = pos + 4 + unitLength;
    const version = debugLine.readUInt16LE(pos + 4);
    const headerLength = debugLine.readUInt32LE(pos + 6);
    const programStart = pos + 10 + headerLength;
    if (programStart > unitEnd) {
      break;
    }

    let hdr = pos + 10;
    const minInsnLen = debugLine[hdr++];
    if (version >= 4) {
      hdr++; // maximum_operations_per_instruction
    }
    const defaultIsStmt = debugLine[hdr++];
    const lineBase = debugLine.readInt8(hdr++);
    const lineRange = debugLine[hdr++];
    const opcodeBase = debugLine[hdr++];
    const stdOpLengths: number[] = [0];
    for (let op = 1; op < opcodeBase && hdr < programStart; op++) {
      stdOpLengths.push(debugLine[hdr++]);
    }

    // Skip include_directories
    while (hdr < programStart && debugLine[hdr] !== 0) {
      hdr = skipCString(debugLine, hdr);
    }
    if (hdr < programStart && debugLine[hdr] === 0) {
      hdr++;
    }

    // Count file_names
    let fileCount = 0;
    while (hdr < programStart && debugLine[hdr] !== 0) {
      hdr = skipCString(debugLine, hdr);
      hdr = readUleb128(debugLine, hdr).nextPos; // dir idx
      hdr = readUleb128(debugLine, hdr).nextPos; // mtime
      hdr = readUleb128(debugLine, hdr).nextPos; // size
      fileCount++;
    }

    // Execute line number state machine
    let p = programStart;
    let address = 0n;
    let file = 1;
    let line = 1;
    let endedWithEndSequence = false;
    const rows: LineRow[] = [];

    const resetRegs = (): void => {
      address = 0n;
      file = 1;
      line = 1;
    };

    while (p < unitEnd) {
      const op = debugLine[p++];
      if (op === 0) {
        const extLen = readUleb128(debugLine, p);
        p = extLen.nextPos;
        const extEnd = p + extLen.value;
        if (extEnd > unitEnd || p >= extEnd) {
          p = unitEnd;
          break;
        }
        const subOp = debugLine[p++];
        if (subOp === 1 /* DW_LNE_end_sequence */) {
          rows.push({ address, file, line, isEndSequence: true });
          resetRegs();
          endedWithEndSequence = true;
        } else if (subOp === 2 /* DW_LNE_set_address */) {
          const ptrSize = extEnd - p;
          address = readAddress(debugLine, p, ptrSize === 8 || ptrSize === 4 ? ptrSize : fallbackAddrSize);
          endedWithEndSequence = false;
        }
        p = extEnd;
      } else if (op < opcodeBase) {
        endedWithEndSequence = false;
        switch (op) {
          case 1: // DW_LNS_copy
            rows.push({ address, file, line, isEndSequence: false });
            break;
          case 2: { // DW_LNS_advance_pc
            const adv = readUleb128(debugLine, p);
            p = adv.nextPos;
            address += BigInt(adv.value * minInsnLen);
            break;
          }
          case 3: { // DW_LNS_advance_line
            const adv = readSleb128(debugLine, p);
            p = adv.nextPos;
            line += adv.value;
            break;
          }
          case 4: { // DW_LNS_set_file
            const f = readUleb128(debugLine, p);
            p = f.nextPos;
            file = f.value;
            break;
          }
          case 8: { // DW_LNS_const_add_pc
            const adj = 255 - opcodeBase;
            const addrInc = Math.floor(adj / lineRange) * minInsnLen;
            address += BigInt(addrInc);
            break;
          }
          case 9: // DW_LNS_fixed_advance_pc
            if (p + 2 <= unitEnd) {
              address += BigInt(debugLine.readUInt16LE(p));
              p += 2;
            }
            break;
          default: {
            const argCount = stdOpLengths[op] ?? 0;
            for (let a = 0; a < argCount && p < unitEnd; a++) {
              p = readUleb128(debugLine, p).nextPos;
            }
            break;
          }
        }
      } else {
        endedWithEndSequence = false;
        const adj = op - opcodeBase;
        const addrInc = Math.floor(adj / lineRange) * minInsnLen;
        const lineInc = lineBase + (adj % lineRange);
        address += BigInt(addrInc);
        line += lineInc;
        rows.push({ address, file, line, isEndSequence: false });
      }
    }

    units.push({
      offset: pos,
      unitLength,
      unitEnd,
      version,
      minInsnLen: Math.max(1, minInsnLen),
      defaultIsStmt,
      fileCount,
      endedWithEndSequence,
      rows
    });
    pos = unitEnd;
  }

  return units;
}

function findFirstBodyRowInRange(sortedRows: LineRow[], lowPc: bigint, highPc: bigint): LineRow | undefined {
  let lo = 0;
  let hi = sortedRows.length - 1;
  let ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (sortedRows[mid].address >= lowPc) {
      ans = mid;
      hi = mid - 1;
    } else {
      lo = mid + 1;
    }
  }
  if (ans >= 0 && sortedRows[ans].address < highPc) {
    return sortedRows[ans];
  }
  return undefined;
}

function encodeProloguePatchesForUnit(
  unit: DebugLineUnit,
  addrSize: number,
  patches: Array<{ lowPc: bigint; endPc: bigint; file: number; line: number }>
): Buffer {
  const bytes: number[] = [];
  if (!unit.endedWithEndSequence) {
    bytes.push(0x00, 0x01, 0x01); // DW_LNE_end_sequence
  }

  for (const patch of patches) {
    if (unit.defaultIsStmt === 0) {
      bytes.push(0x06); // DW_LNS_negate_stmt -> is_stmt = 1
    }
    if (patch.file !== 1) {
      bytes.push(0x04, ...encodeUleb128(patch.file)); // DW_LNS_set_file
    }
    bytes.push(0x00, 1 + addrSize, 0x02, ...encodeAddress(patch.lowPc, addrSize)); // DW_LNE_set_address
    if (patch.line !== 1) {
      bytes.push(0x03, ...encodeSleb128(patch.line - 1)); // DW_LNS_advance_line
    }
    bytes.push(0x01); // DW_LNS_copy
    const deltaBytes = Number(patch.endPc - patch.lowPc);
    const addrAdvance = Math.max(1, Math.floor(deltaBytes / unit.minInsnLen));
    bytes.push(0x02, ...encodeUleb128(addrAdvance)); // DW_LNS_advance_pc
    bytes.push(0x00, 0x01, 0x01); // DW_LNE_end_sequence
  }

  return Buffer.from(bytes);
}

/**
 * Computes patched `.debug_line` and `.debug_info` sections so every user function whose
 * body has DWARF line records also has its `[low_pc, first_body_pc)` prologue covered.
 * Enables GDB `step` (F11) with `step-mode off` to enter direct and function-pointer calls.
 */
export function patchDebugLineProloguesInDwarf(
  debugInfo: Buffer,
  debugAbbrev: Buffer,
  debugLine: Buffer,
  defaultIs64Bit: boolean
): DbgLinePatchResult {
  if (debugInfo.length === 0 || debugAbbrev.length === 0 || debugLine.length === 0) {
    return { changed: false, patchedFunctionsCount: 0, patchedCuCount: 0 };
  }

  const cus = parseCompileUnitsAndSubprograms(debugInfo, debugAbbrev);
  const units = parseDebugLineUnits(debugLine, defaultIs64Bit ? 8 : 4);
  if (cus.length === 0 || units.length === 0) {
    return { changed: false, patchedFunctionsCount: 0, patchedCuCount: 0 };
  }

  const unitByOffset = new Map<number, DebugLineUnit>();
  const rowsByUnitOffset = new Map<number, LineRow[]>();
  const addrSizeByUnitOffset = new Map<number, number>();
  for (const u of units) {
    unitByOffset.set(u.offset, u);
    const activeRows = u.rows.filter((r) => !r.isEndSequence);
    activeRows.sort((a, b) => (a.address < b.address ? -1 : a.address > b.address ? 1 : 0));
    rowsByUnitOffset.set(u.offset, activeRows);
  }

  const patchesByUnitOffset = new Map<number, Array<{ lowPc: bigint; endPc: bigint; file: number; line: number }>>();
  let patchedFunctionsCount = 0;

  for (const cu of cus) {
    const unit = unitByOffset.get(cu.stmtListOffset);
    const sortedRows = rowsByUnitOffset.get(cu.stmtListOffset);
    if (!unit || !sortedRows || sortedRows.length === 0) {
      continue;
    }
    addrSizeByUnitOffset.set(unit.offset, cu.addressSize);

    for (const fn of cu.subprograms) {
      const firstRow = findFirstBodyRowInRange(sortedRows, fn.lowPc, fn.highPc);
      if (!firstRow || firstRow.address <= fn.lowPc) {
        continue;
      }

      const targetFile = fn.declFile > 0 && (unit.fileCount === 0 || fn.declFile <= unit.fileCount)
        ? fn.declFile
        : firstRow.file;
      const targetLine = fn.declLine > 0 && fn.declLine <= firstRow.line
        ? fn.declLine
        : firstRow.line;

      let list = patchesByUnitOffset.get(unit.offset);
      if (!list) {
        list = [];
        patchesByUnitOffset.set(unit.offset, list);
      }
      list.push({
        lowPc: fn.lowPc,
        endPc: firstRow.address,
        file: targetFile,
        line: targetLine
      });
      patchedFunctionsCount++;
    }
  }

  if (patchedFunctionsCount === 0) {
    return { changed: false, patchedFunctionsCount: 0, patchedCuCount: 0 };
  }

  // Rebuild .debug_line appending prologue coverages at the end of each affected unit
  const newUnitOffsets = new Map<number, number>();
  const chunks: Buffer[] = [];
  let cursor = 0;
  let newPos = 0;

  for (const unit of units) {
    if (unit.offset > cursor) {
      const gapChunk = debugLine.subarray(cursor, unit.offset);
      chunks.push(gapChunk);
      newPos += gapChunk.length;
    }
    newUnitOffsets.set(unit.offset, newPos);

    const patches = patchesByUnitOffset.get(unit.offset);
    const unitBytes = Buffer.from(debugLine.subarray(unit.offset, unit.unitEnd));
    if (patches && patches.length > 0) {
      const addrSize = addrSizeByUnitOffset.get(unit.offset) ?? (defaultIs64Bit ? 8 : 4);
      const appended = encodeProloguePatchesForUnit(unit, addrSize, patches);
      unitBytes.writeUInt32LE(unit.unitLength + appended.length, 0);
      chunks.push(unitBytes, appended);
      newPos += unitBytes.length + appended.length;
    } else {
      chunks.push(unitBytes);
      newPos += unitBytes.length;
    }
    cursor = unit.unitEnd;
  }

  if (cursor < debugLine.length) {
    chunks.push(debugLine.subarray(cursor));
  }

  const updatedDebugLine = Buffer.concat(chunks);
  const updatedDebugInfo = Buffer.from(debugInfo);

  // Shift DW_AT_stmt_list offsets inside .debug_info to match updated .debug_line unit offsets
  for (const cu of cus) {
    if (cu.stmtListFieldOffset >= 0 && cu.stmtListFieldOffset + 4 <= updatedDebugInfo.length) {
      const shifted = newUnitOffsets.get(cu.stmtListOffset);
      if (shifted !== undefined && shifted !== cu.stmtListOffset) {
        updatedDebugInfo.writeUInt32LE(shifted, cu.stmtListFieldOffset);
      }
    }
  }

  return {
    changed: true,
    patchedFunctionsCount,
    patchedCuCount: patchesByUnitOffset.size,
    updatedDebugLine,
    updatedDebugInfo
  };
}

/**
 * Convenience helper reading a PE executable file and computing DWARF prologue line patches.
 */
export function computePeDebugLineProloguePatches(executablePath: string): DbgLinePatchResult {
  const buf = fs.readFileSync(executablePath);
  const parsed = parsePeDwarfInfo(buf);
  if (!parsed) {
    return { changed: false, patchedFunctionsCount: 0, patchedCuCount: 0 };
  }
  const infoSec = parsed.sections.get('.debug_info') ?? parsed.sections.get('.db_info');
  const abbrevSec = parsed.sections.get('.debug_abbrev') ?? parsed.sections.get('.db_abbv');
  const lineSec = parsed.sections.get('.debug_line') ?? parsed.sections.get('.db_line');
  if (!infoSec || !abbrevSec || !lineSec) {
    return { changed: false, patchedFunctionsCount: 0, patchedCuCount: 0 };
  }
  return patchDebugLineProloguesInDwarf(infoSec.data, abbrevSec.data, lineSec.data, parsed.is64Bit);
}
