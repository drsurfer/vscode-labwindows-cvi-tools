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
  const convertArchitecturePath = (value: string): string => {
    let converted = value;
    if (is64) {
      converted = converted
        .replace(/([/\\])msvc(?=[/\\])/gi, '$1msvc64')
        .replace(/([/\\])x86(?=[/\\]|$)/gi, '$1x64');
    } else {
      converted = converted
        .replace(/([/\\])msvc64(?=[/\\])/gi, '$1msvc')
        .replace(/([/\\])x64(?=[/\\]|$)/gi, '$1x86');
    }
    return converted;
  };

  for (const section of fileSections) {
    const fileType = unquote(section.get('File Type')) ?? 'Unknown';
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

    // Convert compiler-library and Windows SDK architecture directories to match the build.
    const originalPath = rawRelPath ?? rawAbsPath ?? '';
    const newRelPath = rawRelPath ? convertArchitecturePath(rawRelPath) : undefined;
    const newAbsPath = rawAbsPath ? convertArchitecturePath(rawAbsPath) : undefined;
    const pathChanged = (newRelPath !== undefined && newRelPath !== rawRelPath)
      || (newAbsPath !== undefined && newAbsPath !== rawAbsPath);
    if (newRelPath !== undefined && newRelPath !== rawRelPath) {
      section.set('Path Rel Path', quote(newRelPath));
    }
    if (newAbsPath !== undefined && newAbsPath !== rawAbsPath) {
      setPossiblyLongValue(section, 'Path', fromCviPath(newAbsPath));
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
