import * as path from 'path';
import { IniDocument, IniSection } from './iniDocument';
import { fromCviPath, quote, unquote } from '../utils/pathUtils';
import {
  readText,
  writeText,
  defaultFolderForType,
  reconstructValue,
  setPossiblyLongValue,
  parseBoolean
} from './cviIniUtils';

export interface DebugLibrarySwitchResult {
  changed: boolean;
  included: string[];
  excluded: string[];
}

export interface LibrarySyncResult extends DebugLibrarySwitchResult {
  convertedPaths: Array<{ file: string; from: string; to: string }>;
}

export function synchronizeProjectLibraries(projectPath: string, isDebug: boolean, is64: boolean): LibrarySyncResult {
  const document = IniDocument.parse(readText(projectPath));
  const fileSections = document.sections.filter((section) => /^File \d{4}$/i.test(section.name));

  interface LibEntry {
    section: IniSection;
    fileName: string;
    baseName: string;
    isCandidateDebug: boolean;
    stem: string;
    inLibraryFolder: boolean;
  }

  const libEntries: LibEntry[] = [];
  let changed = false;
  const included: string[] = [];
  const excluded: string[] = [];
  const convertedPaths: Array<{ file: string; from: string; to: string }> = [];

  for (const section of fileSections) {
    const fileType = unquote(section.get('File Type')) ?? 'Other';
    const folder = unquote(section.get('Folder')) ?? defaultFolderForType(fileType);

    const rawRelPath = unquote(section.get('Path Rel Path'));
    const rawAbsPath = reconstructValue(section, 'Path');
    const rawPath = rawRelPath ?? rawAbsPath ?? '';
    const fileName = path.basename(fromCviPath(rawPath));
    const isLib = fileType === 'Library' || /\.lib$/i.test(fileName);
    if (!isLib) {
      continue;
    }

    const inLibraryFolder = folder === 'Library Files' || fileType === 'Library';
    const baseName = fileName.replace(/\.lib$/i, '');
    const isCandidateDebug = /_debug$/i.test(baseName);
    const stem = isCandidateDebug ? baseName.replace(/_debug$/i, '') : baseName;

    libEntries.push({ section, fileName, baseName, isCandidateDebug, stem, inLibraryFolder });

    // Path conversion for 32/64 bit (msvc vs msvc64)
    let pathChanged = false;
    const originalPath = rawRelPath ?? rawAbsPath ?? '';
    if (is64) {
      if (rawRelPath && /(?<=[/\\])msvc(?=[/\\])/i.test(rawRelPath)) {
        const newRel = rawRelPath.replace(/(?<=[/\\])msvc(?=[/\\])/gi, 'msvc64');
        section.set('Path Rel Path', quote(newRel));
        pathChanged = true;
      }
      if (rawAbsPath && /(?<=[/\\])msvc(?=[/\\])/i.test(rawAbsPath)) {
        const newAbs = rawAbsPath.replace(/(?<=[/\\])msvc(?=[/\\])/gi, 'msvc64');
        setPossiblyLongValue(section, 'Path', fromCviPath(newAbs));
        pathChanged = true;
      }
    } else {
      if (rawRelPath && /(?<=[/\\])msvc64(?=[/\\])/i.test(rawRelPath)) {
        const newRel = rawRelPath.replace(/(?<=[/\\])msvc64(?=[/\\])/gi, 'msvc');
        section.set('Path Rel Path', quote(newRel));
        pathChanged = true;
      }
      if (rawAbsPath && /(?<=[/\\])msvc64(?=[/\\])/i.test(rawAbsPath)) {
        const newAbs = rawAbsPath.replace(/(?<=[/\\])msvc64(?=[/\\])/gi, 'msvc');
        setPossiblyLongValue(section, 'Path', fromCviPath(newAbs));
        pathChanged = true;
      }
    }

    if (pathChanged) {
      changed = true;
      const updatedPath = unquote(section.get('Path Rel Path')) ?? reconstructValue(section, 'Path') ?? '';
      convertedPaths.push({ file: fileName, from: originalPath, to: updatedPath });
    }
  }

  const libraryFolderEntries = libEntries.filter((e) => e.inLibraryFolder);
  const stemsWithDebug = new Set(libraryFolderEntries.filter((e) => e.isCandidateDebug).map((e) => e.stem.toLowerCase()));
  const stemsWithRelease = new Set(libraryFolderEntries.filter((e) => !e.isCandidateDebug).map((e) => e.stem.toLowerCase()));
  const pairedStems = new Set([...stemsWithDebug].filter((stem) => stemsWithRelease.has(stem)));

  for (const entry of libraryFolderEntries) {
    if (!pairedStems.has(entry.stem.toLowerCase())) {
      continue;
    }

    const shouldExclude = entry.isCandidateDebug ? !isDebug : isDebug;
    const currentExclude = parseBoolean(entry.section.get('Exclude'));

    if (currentExclude !== shouldExclude) {
      entry.section.set('Exclude', shouldExclude ? 'True' : 'False');
      changed = true;
      if (shouldExclude) {
        excluded.push(entry.fileName);
      } else {
        included.push(entry.fileName);
      }
    }
  }

  if (changed) {
    writeText(projectPath, document.toString());
  }

  return { changed, included, excluded, convertedPaths };
}

export function setDebugLibraryExclusions(projectPath: string, isDebug: boolean, is64 = false): DebugLibrarySwitchResult {
  return synchronizeProjectLibraries(projectPath, isDebug, is64);
}
