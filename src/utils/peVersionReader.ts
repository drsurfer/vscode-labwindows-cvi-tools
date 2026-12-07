import * as fs from 'fs';

const RT_VERSION = 16;
const VS_FFI_SIGNATURE = 0xfeef04bd;
const PE32_MAGIC = 0x10b;
const PE32_PLUS_MAGIC = 0x20b;

interface PeSection {
  virtualAddress: number;
  virtualSize: number;
  rawSize: number;
  rawPointer: number;
}

interface ResourceLocation {
  rva: number;
  size: number;
  sections: PeSection[];
}

function readExact(fd: number, offset: number, length: number): Buffer {
  const buf = Buffer.alloc(length);
  const bytesRead = fs.readSync(fd, buf, 0, length, offset);
  return bytesRead === length ? buf : buf.subarray(0, bytesRead);
}

function rvaToFileOffset(rva: number, sections: PeSection[]): number | undefined {
  for (const sec of sections) {
    const span = Math.max(sec.virtualSize, sec.rawSize);
    if (rva >= sec.virtualAddress && rva < sec.virtualAddress + span) {
      return sec.rawPointer + (rva - sec.virtualAddress);
    }
  }
  return undefined;
}

function findFirstVersionResourceData(
  fd: number,
  rsrcFileBase: number,
  sections: PeSection[]
): Buffer | undefined {
  const readDir = (dirOffset: number): Array<{ id: number; isDir: boolean; childOffset: number }> => {
    const hdr = readExact(fd, dirOffset, 16);
    if (hdr.length < 16) {
      return [];
    }
    const namedCount = hdr.readUInt16LE(12);
    const idCount = hdr.readUInt16LE(14);
    const total = namedCount + idCount;
    const entries: Array<{ id: number; isDir: boolean; childOffset: number }> = [];
    const entryBytes = readExact(fd, dirOffset + 16, total * 8);
    for (let i = 0; i < total && (i + 1) * 8 <= entryBytes.length; i++) {
      const idOrName = entryBytes.readUInt32LE(i * 8);
      const offsetToData = entryBytes.readUInt32LE(i * 8 + 4);
      entries.push({
        id: idOrName,
        isDir: (offsetToData & 0x80000000) !== 0,
        childOffset: rsrcFileBase + (offsetToData & 0x7fffffff)
      });
    }
    return entries;
  };

  // Level 1: Resource types -> look for RT_VERSION (16)
  const typeEntry = readDir(rsrcFileBase).find((e) => e.id === RT_VERSION && e.isDir);
  if (!typeEntry) {
    return undefined;
  }

  // Level 2: Resource Name/ID -> pick first entry
  const nameEntry = readDir(typeEntry.childOffset)[0];
  if (!nameEntry || !nameEntry.isDir) {
    return undefined;
  }

  // Level 3: Language -> pick first leaf data entry
  const langEntry = readDir(nameEntry.childOffset).find((e) => !e.isDir);
  if (!langEntry) {
    return undefined;
  }

  const dataEntry = readExact(fd, langEntry.childOffset, 16);
  if (dataEntry.length < 16) {
    return undefined;
  }
  const dataRva = dataEntry.readUInt32LE(0);
  const dataSize = dataEntry.readUInt32LE(4);
  if (dataSize === 0 || dataSize > 1024 * 1024) {
    return undefined;
  }
  const dataOffset = rvaToFileOffset(dataRva, sections);
  if (dataOffset === undefined) {
    return undefined;
  }
  return readExact(fd, dataOffset, dataSize);
}

function locateVersionResourceLocation(fd: number): ResourceLocation | undefined {
  const dosHeader = readExact(fd, 0, 64);
  if (dosHeader.length < 64 || dosHeader.toString('ascii', 0, 2) !== 'MZ') {
    return undefined;
  }
  const peOffset = dosHeader.readUInt32LE(60);
  const peHeader = readExact(fd, peOffset, 24);
  if (peHeader.length < 24 || peHeader.toString('ascii', 0, 4) !== 'PE\0\0') {
    return undefined;
  }
  const numberOfSections = peHeader.readUInt16LE(6);
  const sizeOfOptionalHeader = peHeader.readUInt16LE(20);
  const optOffset = peOffset + 24;
  const optHeader = readExact(fd, optOffset, sizeOfOptionalHeader);
  if (optHeader.length < 2) {
    return undefined;
  }
  const magic = optHeader.readUInt16LE(0);
  const dataDirStart = magic === PE32_MAGIC ? 96 : magic === PE32_PLUS_MAGIC ? 112 : -1;
  // DataDirectory[2] is the Resource Table (offset = dataDirStart + 2 * 8)
  if (dataDirStart < 0 || optHeader.length < dataDirStart + 24) {
    return undefined;
  }
  const rsrcRva = optHeader.readUInt32LE(dataDirStart + 16);
  const rsrcSize = optHeader.readUInt32LE(dataDirStart + 20);
  if (rsrcRva === 0 || rsrcSize === 0) {
    return undefined;
  }

  const secOffset = optOffset + sizeOfOptionalHeader;
  const secBytes = readExact(fd, secOffset, numberOfSections * 40);
  const sections: PeSection[] = [];
  for (let i = 0; i < numberOfSections && (i + 1) * 40 <= secBytes.length; i++) {
    const base = i * 40;
    sections.push({
      virtualSize: secBytes.readUInt32LE(base + 8),
      virtualAddress: secBytes.readUInt32LE(base + 12),
      rawSize: secBytes.readUInt32LE(base + 16),
      rawPointer: secBytes.readUInt32LE(base + 20)
    });
  }

  return { rva: rsrcRva, size: rsrcSize, sections };
}

/**
 * Extracts a 4-part PE File Version string (`major.minor.build.revision`) directly
 * from a Windows PE executable's `VS_FIXEDFILEINFO` resource without spawning processes.
 */
export function parsePeFixedFileVersion(versionResource: Buffer): string | undefined {
  // Search DWORD-aligned offsets inside VS_VERSIONINFO for VS_FIXEDFILEINFO (0xFEEF04BD)
  for (let offset = 0; offset + 52 <= versionResource.length; offset += 2) {
    if (versionResource.readUInt32LE(offset) === VS_FFI_SIGNATURE) {
      const ms = versionResource.readUInt32LE(offset + 8);
      const ls = versionResource.readUInt32LE(offset + 12);
      const major = (ms >>> 16) & 0xffff;
      const minor = ms & 0xffff;
      const build = (ls >>> 16) & 0xffff;
      const revision = ls & 0xffff;
      return `${major}.${minor}.${build}.${revision}`;
    }
  }
  return undefined;
}

/**
 * Reads a named string entry (such as `CompanyName`) from a binary PE `VS_VERSIONINFO` resource buffer.
 */
export function parsePeVersionStringValue(versionResource: Buffer, targetKey: string): string | undefined {
  const align4 = (n: number): number => (n + 3) & ~3;

  const readNode = (start: number): {
    totalLen: number;
    valueLen: number;
    type: number;
    key: string;
    valueOffset: number;
    childrenOffset: number;
  } | undefined => {
    if (start + 6 > versionResource.length) {
      return undefined;
    }
    const totalLen = versionResource.readUInt16LE(start);
    const valueLen = versionResource.readUInt16LE(start + 2);
    const type = versionResource.readUInt16LE(start + 4);
    if (totalLen < 6 || start + totalLen > versionResource.length) {
      return undefined;
    }
    let pos = start + 6;
    while (pos + 1 < start + totalLen) {
      if (versionResource.readUInt16LE(pos) === 0) {
        const key = versionResource.subarray(start + 6, pos).toString('utf16le');
        const valueOffset = align4(pos + 2);
        const valueByteLen = type === 1 ? valueLen * 2 : valueLen;
        const childrenOffset = align4(valueOffset + valueByteLen);
        return { totalLen, valueLen, type, key, valueOffset, childrenOffset };
      }
      pos += 2;
    }
    return undefined;
  };

  const root = readNode(0);
  if (!root) {
    return undefined;
  }

  let cursor = root.childrenOffset;
  while (cursor < root.totalLen) {
    const child = readNode(cursor);
    if (!child) {
      break;
    }
    if (child.key === 'StringFileInfo') {
      let tablePos = child.childrenOffset;
      const tableEnd = cursor + child.totalLen;
      while (tablePos < tableEnd) {
        const table = readNode(tablePos);
        if (!table) {
          break;
        }
        let strPos = table.childrenOffset;
        const strEnd = tablePos + table.totalLen;
        while (strPos < strEnd) {
          const strNode = readNode(strPos);
          if (!strNode) {
            break;
          }
          if (strNode.key.toLowerCase() === targetKey.toLowerCase() && strNode.type === 1) {
            const rawVal = versionResource
              .subarray(strNode.valueOffset, Math.min(strNode.valueOffset + strNode.valueLen * 2, strPos + strNode.totalLen))
              .toString('utf16le');
            return rawVal.replace(/\0+$/, '');
          }
          strPos = align4(strPos + strNode.totalLen);
        }
        tablePos = align4(tablePos + table.totalLen);
      }
    }
    cursor = align4(cursor + child.totalLen);
  }

  return undefined;
}

/**
 * Reads the binary `RT_VERSION` (`VS_VERSIONINFO`) resource slice from a PE executable or DLL.
 */
export function readPeVersionResourceBuffer(exePath: string): Buffer | undefined {
  if (!exePath || !fs.existsSync(exePath)) {
    return undefined;
  }
  let fd: number | undefined;
  try {
    fd = fs.openSync(exePath, 'r');
    const loc = locateVersionResourceLocation(fd);
    if (!loc) {
      return undefined;
    }
    const rsrcFileOffset = rvaToFileOffset(loc.rva, loc.sections);
    if (rsrcFileOffset === undefined) {
      return undefined;
    }
    return findFirstVersionResourceData(fd, rsrcFileOffset, loc.sections);
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close error
      }
    }
  }
}

/**
 * Returns the 4-part PE FileVersion (`major.minor.build.revision`) of a Windows binary, or `undefined`.
 */
export function readPeFileVersion(exePath: string): string | undefined {
  const buf = readPeVersionResourceBuffer(exePath);
  return buf ? parsePeFixedFileVersion(buf) : undefined;
}

/**
 * Reads the `CompanyName` string from a Windows PE executable's `VS_VERSIONINFO` resource, or `undefined`.
 */
export function readPeCompanyName(exePath: string): string | undefined {
  const buf = readPeVersionResourceBuffer(exePath);
  return buf ? parsePeVersionStringValue(buf, 'CompanyName') : undefined;
}
