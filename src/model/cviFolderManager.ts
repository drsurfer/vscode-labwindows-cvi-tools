import * as path from 'path';
import { IniDocument, IniSection } from './iniDocument';
import { CviProject } from './types';
import { normalizeRelativePath, quote, unquote } from '../utils/pathUtils';
import {
  readText,
  writeText,
  fileTypeForPath,
  normalizeLogicalFolder,
  isSameOrDescendantFolder,
  replaceFolderPrefix,
  setPossiblyLongValue
} from './cviIniUtils';

export class CviFolderManager {
  addFilesToProject(
    projectPath: string,
    filePaths: string[],
    folderOverride?: string,
    parseProjectFn?: (projectPath: string) => CviProject
  ): number {
    const document = IniDocument.parse(readText(projectPath));
    const header = document.getSection('Project Header');
    if (!header) {
      throw new Error('Invalid CVI project: missing [Project Header].');
    }

    const projectDirectory = path.dirname(projectPath);
    const existingFiles = parseProjectFn
      ? parseProjectFn(projectPath).files.map((file) => path.normalize(file.absolutePath).toLowerCase())
      : [];
    let nextId = document.sections
      .filter((section) => /^File \d{4}$/i.test(section.name))
      .map((section) => Number(section.name.match(/\d{4}/)?.[0] ?? '0'))
      .reduce((max, value) => Math.max(max, value), 0) + 1;
    let added = 0;

    for (const filePath of filePaths) {
      const normalized = path.normalize(filePath).toLowerCase();
      if (existingFiles.includes(normalized)) {
        continue;
      }

      const fileType = fileTypeForPath(filePath);
      const folder = folderOverride !== undefined ? folderOverride.trim() : '';
      const relativePath = normalizeRelativePath(projectDirectory, filePath);
      const sectionName = `File ${String(nextId).padStart(4, '0')}`;
      const section = new IniSection(sectionName, []);
      section.set('File Type', quote(fileType));
      section.set('Res Id', String(nextId));
      section.set('Path Is Rel', 'True');
      section.set('Path Rel To', quote('Project'));
      section.set('Path Rel Path', quote(relativePath));
      setPossiblyLongValue(section, 'Path', filePath);
      section.set('Exclude', 'False');
      if (fileType === 'CSource') {
        section.set('Compile Into Object File', 'False');
      }
      section.set('Project Flags', '0');
      this.setFileFolder(section, document, folder);
      section.lines.push('');
      document.addSection(section, 'Folders');
      existingFiles.push(normalized);
      nextId += 1;
      added += 1;
    }

    header.set('Number of Files', String(Number(header.get('Number of Files') ?? '0') + added));
    writeText(projectPath, document.toString());
    return added;
  }

  removeFileFromProject(projectPath: string, sectionName: string): void {
    const document = IniDocument.parse(readText(projectPath));
    const header = document.getSection('Project Header');
    if (!header) {
      throw new Error('Invalid CVI project: missing [Project Header].');
    }
    if (!document.getSection(sectionName)) {
      return;
    }
    document.removeSection(sectionName);
    const remaining = document.sections.filter((section) => /^File \d{4}$/i.test(section.name));
    header.set('Number of Files', String(remaining.length));
    writeText(projectPath, document.toString());
  }

  setFileExcluded(projectPath: string, sectionName: string, excluded: boolean): void {
    const section = this.requireProjectFileSection(projectPath, sectionName);
    section.section.set('Exclude', excluded ? 'True' : 'False');
    writeText(projectPath, section.document.toString());
  }

  setCompileIntoObjectFile(projectPath: string, sectionName: string, enabled: boolean): void {
    const section = this.requireProjectFileSection(projectPath, sectionName);
    const fileType = unquote(section.section.get('File Type')) ?? 'Unknown';
    if (fileType !== 'CSource') {
      throw new Error('The .Obj option is available only for C source files.');
    }
    section.section.set('Compile Into Object File', enabled ? 'True' : 'False');
    writeText(projectPath, section.document.toString());
  }

  replaceFileInProject(projectPath: string, sectionName: string, replacementPath: string): void {
    const { document, section } = this.requireProjectFileSection(projectPath, sectionName);
    const projectDirectory = path.dirname(projectPath);
    const fileType = fileTypeForPath(replacementPath);
    section.set('File Type', quote(fileType));
    section.set('Path Is Rel', 'True');
    section.set('Path Rel To', quote('Project'));
    section.set('Path Rel Path', quote(normalizeRelativePath(projectDirectory, replacementPath)));
    setPossiblyLongValue(section, 'Path', replacementPath);
    if (fileType === 'CSource') {
      if (!section.has('Compile Into Object File')) {
        section.set('Compile Into Object File', 'False');
      }
    } else {
      section.delete('Compile Into Object File');
    }
    writeText(projectPath, document.toString());
  }

  addFolderToProject(projectPath: string, folder: string): void {
    const normalizedFolder = normalizeLogicalFolder(folder);
    if (!normalizedFolder) {
      throw new Error('A non-empty CVI logical folder name is required.');
    }
    const document = IniDocument.parse(readText(projectPath));
    this.ensureProjectFolder(document, normalizedFolder);
    writeText(projectPath, document.toString());
  }

  renameFolderInProject(projectPath: string, oldFolder: string, newFolder: string): void {
    const oldNormalized = normalizeLogicalFolder(oldFolder);
    const newNormalized = normalizeLogicalFolder(newFolder);
    if (!oldNormalized || !newNormalized) {
      throw new Error('Both CVI logical folder names are required.');
    }
    if (oldNormalized.toLowerCase() === newNormalized.toLowerCase()) {
      return;
    }

    const document = IniDocument.parse(readText(projectPath));
    const foldersSection = document.ensureSection('Folders', 'Custom Build Configs');

    for (const { key, value } of foldersSection.entries()) {
      const match = key.match(/^Folder (\d+)$/i);
      if (match) {
        const id = match[1];
        const currentPath = normalizeLogicalFolder(unquote(value) ?? '');
        if (isSameOrDescendantFolder(currentPath, oldNormalized)) {
          const updatedPath = replaceFolderPrefix(currentPath, oldNormalized, newNormalized);
          foldersSection.set(`Folder ${id}`, quote(updatedPath));
          const newBasename = updatedPath.includes('/') ? updatedPath.slice(updatedPath.lastIndexOf('/') + 1) : updatedPath;
          foldersSection.set(`FolderEx ${id}`, quote(newBasename));
        }
      }
    }

    for (const section of document.sections.filter((candidate) => /^File \d{4}$/i.test(candidate.name))) {
      const current = normalizeLogicalFolder(unquote(section.get('Folder')) ?? '');
      if (isSameOrDescendantFolder(current, oldNormalized)) {
        const updatedPath = replaceFolderPrefix(current, oldNormalized, newNormalized);
        section.set('Folder', quote(updatedPath));
      }
    }

    this.ensureProjectFolder(document, newNormalized);
    writeText(projectPath, document.toString());
  }

  removeFolderFromProject(projectPath: string, folder: string, removeFileReferences: boolean): void {
    const normalized = normalizeLogicalFolder(folder);
    if (!normalized) {
      throw new Error('A CVI logical folder name is required.');
    }

    const document = IniDocument.parse(readText(projectPath));
    const parentFolder = normalized.includes('/') ? normalized.slice(0, normalized.lastIndexOf('/')) : '';
    for (const section of [...document.sections].filter((candidate) => /^File \d{4}$/i.test(candidate.name))) {
      const current = normalizeLogicalFolder(unquote(section.get('Folder')) ?? '');
      if (!isSameOrDescendantFolder(current, normalized)) {
        continue;
      }
      if (removeFileReferences) {
        document.removeSection(section.name);
      } else {
        const suffix = current.slice(normalized.length).replace(/^\/+/, '');
        const target = [parentFolder, suffix].filter(Boolean).join('/');
        this.setFileFolder(section, document, target);
      }
    }

    const foldersSection = document.ensureSection('Folders', 'Custom Build Configs');
    const existing = foldersSection.entries()
      .filter(({ key }) => /^Folder \d+$/i.test(key))
      .map(({ value }) => normalizeLogicalFolder(unquote(value) ?? ''))
      .filter((f) => !isSameOrDescendantFolder(f, normalized));

    this.rewriteFoldersSection(document, foldersSection, existing);

    const header = document.getSection('Project Header');
    if (header) {
      header.set('Number of Files', String(document.sections.filter((section) => /^File \d{4}$/i.test(section.name)).length));
    }
    writeText(projectPath, document.toString());
  }

  moveFilesToFolderInProject(projectPath: string, sectionNames: string[], folder: string): number {
    const normalizedFolder = normalizeLogicalFolder(folder);
    const sectionNameSet = new Set(sectionNames.map((name) => name.trim()).filter(Boolean));
    if (sectionNameSet.size === 0) {
      return 0;
    }

    const document = IniDocument.parse(readText(projectPath));
    let moved = 0;
    for (const section of document.sections.filter((candidate) => /^File \d{4}$/i.test(candidate.name))) {
      if (!sectionNameSet.has(section.name)) {
        continue;
      }
      const rawCurrent = unquote(section.get('Folder'));
      const currentFolder = (!rawCurrent || rawCurrent === 'Not In A Folder') ? '' : normalizeLogicalFolder(rawCurrent);
      const rawFolderId = section.get('Folder Id');
      if (currentFolder.toLowerCase() === normalizedFolder.toLowerCase() && (normalizedFolder ? rawFolderId !== undefined : rawFolderId === undefined)) {
        continue;
      }
      this.setFileFolder(section, document, normalizedFolder);
      moved += 1;
    }

    if (moved > 0) {
      writeText(projectPath, document.toString());
    }
    return moved;
  }

  moveFileBefore(projectPath: string, sectionName: string, targetSectionName?: string, targetFolder?: string): boolean {
    const document = IniDocument.parse(readText(projectPath));
    const fileSections = document.sections.filter((s) => /^File \d{4}$/i.test(s.name));
    const sectionIndex = fileSections.findIndex((s) => s.name.toLowerCase() === sectionName.toLowerCase());
    if (sectionIndex < 0) {
      return false;
    }
    const section = fileSections[sectionIndex];
    if (targetFolder !== undefined) {
      this.setFileFolder(section, document, targetFolder);
    }
    fileSections.splice(sectionIndex, 1);
    const targetIndex = targetSectionName
      ? fileSections.findIndex((s) => s.name.toLowerCase() === targetSectionName.toLowerCase())
      : -1;
    if (targetIndex >= 0) {
      fileSections.splice(targetIndex, 0, section);
    } else {
      fileSections.push(section);
    }
    this.resequenceFileSections(document, fileSections);
    writeText(projectPath, document.toString());
    return true;
  }

  moveFileUp(projectPath: string, sectionName: string): boolean {
    const document = IniDocument.parse(readText(projectPath));
    const fileSections = document.sections.filter((s) => /^File \d{4}$/i.test(s.name));
    const target = fileSections.find((s) => s.name.toLowerCase() === sectionName.toLowerCase());
    if (!target) {
      return false;
    }
    const rawTargetFolder = unquote(target.get('Folder'));
    const targetFolder = (!rawTargetFolder || rawTargetFolder === 'Not In A Folder') ? '' : normalizeLogicalFolder(rawTargetFolder);
    const siblings = fileSections.filter((s) => {
      const raw = unquote(s.get('Folder'));
      const f = (!raw || raw === 'Not In A Folder') ? '' : normalizeLogicalFolder(raw);
      return f.toLowerCase() === targetFolder.toLowerCase();
    });
    const siblingIndex = siblings.findIndex((s) => s.name.toLowerCase() === sectionName.toLowerCase());
    if (siblingIndex <= 0) {
      return false;
    }
    const prevSibling = siblings[siblingIndex - 1];
    const prevGlobalIndex = fileSections.indexOf(prevSibling);
    const targetGlobalIndex = fileSections.indexOf(target);
    fileSections.splice(targetGlobalIndex, 1);
    fileSections.splice(prevGlobalIndex, 0, target);
    this.resequenceFileSections(document, fileSections);
    writeText(projectPath, document.toString());
    return true;
  }

  moveFileDown(projectPath: string, sectionName: string): boolean {
    const document = IniDocument.parse(readText(projectPath));
    const fileSections = document.sections.filter((s) => /^File \d{4}$/i.test(s.name));
    const target = fileSections.find((s) => s.name.toLowerCase() === sectionName.toLowerCase());
    if (!target) {
      return false;
    }
    const rawTargetFolder = unquote(target.get('Folder'));
    const targetFolder = (!rawTargetFolder || rawTargetFolder === 'Not In A Folder') ? '' : normalizeLogicalFolder(rawTargetFolder);
    const siblings = fileSections.filter((s) => {
      const raw = unquote(s.get('Folder'));
      const f = (!raw || raw === 'Not In A Folder') ? '' : normalizeLogicalFolder(raw);
      return f.toLowerCase() === targetFolder.toLowerCase();
    });
    const siblingIndex = siblings.findIndex((s) => s.name.toLowerCase() === sectionName.toLowerCase());
    if (siblingIndex < 0 || siblingIndex >= siblings.length - 1) {
      return false;
    }
    const nextSibling = siblings[siblingIndex + 1];
    const nextGlobalIndex = fileSections.indexOf(nextSibling);
    const targetGlobalIndex = fileSections.indexOf(target);
    fileSections.splice(targetGlobalIndex, 1);
    fileSections.splice(nextGlobalIndex, 0, target);
    this.resequenceFileSections(document, fileSections);
    writeText(projectPath, document.toString());
    return true;
  }

  moveFolderBefore(projectPath: string, folder: string, targetFolder?: string): boolean {
    const normalized = normalizeLogicalFolder(folder);
    const normalizedTarget = targetFolder ? normalizeLogicalFolder(targetFolder) : undefined;
    if (!normalized || normalized.toLowerCase() === normalizedTarget?.toLowerCase()) {
      return false;
    }
    const document = IniDocument.parse(readText(projectPath));
    const foldersSection = document.ensureSection('Folders', 'Custom Build Configs');
    const existing = foldersSection.entries()
      .filter(({ key }) => /^Folder \d+$/i.test(key))
      .map(({ value }) => normalizeLogicalFolder(unquote(value) ?? ''))
      .filter(Boolean);
    const idx = existing.findIndex((f) => f.toLowerCase() === normalized.toLowerCase());
    if (idx >= 0) {
      existing.splice(idx, 1);
    }
    const targetIdx = normalizedTarget ? existing.findIndex((f) => f.toLowerCase() === normalizedTarget.toLowerCase()) : -1;
    if (targetIdx >= 0) {
      existing.splice(targetIdx, 0, normalized);
    } else {
      existing.push(normalized);
    }
    this.rewriteFoldersSection(document, foldersSection, existing);
    writeText(projectPath, document.toString());
    return true;
  }

  moveFolderUp(projectPath: string, folder: string): boolean {
    const normalized = normalizeLogicalFolder(folder);
    if (!normalized) {
      return false;
    }
    const document = IniDocument.parse(readText(projectPath));
    const foldersSection = document.ensureSection('Folders', 'Custom Build Configs');
    const existing = foldersSection.entries()
      .filter(({ key }) => /^Folder \d+$/i.test(key))
      .map(({ value }) => normalizeLogicalFolder(unquote(value) ?? ''))
      .filter(Boolean);
    const idx = existing.findIndex((f) => f.toLowerCase() === normalized.toLowerCase());
    if (idx <= 0) {
      return false;
    }
    const temp = existing[idx - 1];
    existing[idx - 1] = existing[idx];
    existing[idx] = temp;
    this.rewriteFoldersSection(document, foldersSection, existing);
    writeText(projectPath, document.toString());
    return true;
  }

  moveFolderDown(projectPath: string, folder: string): boolean {
    const normalized = normalizeLogicalFolder(folder);
    if (!normalized) {
      return false;
    }
    const document = IniDocument.parse(readText(projectPath));
    const foldersSection = document.ensureSection('Folders', 'Custom Build Configs');
    const existing = foldersSection.entries()
      .filter(({ key }) => /^Folder \d+$/i.test(key))
      .map(({ value }) => normalizeLogicalFolder(unquote(value) ?? ''))
      .filter(Boolean);
    const idx = existing.findIndex((f) => f.toLowerCase() === normalized.toLowerCase());
    if (idx < 0 || idx >= existing.length - 1) {
      return false;
    }
    const temp = existing[idx + 1];
    existing[idx + 1] = existing[idx];
    existing[idx] = temp;
    this.rewriteFoldersSection(document, foldersSection, existing);
    writeText(projectPath, document.toString());
    return true;
  }

  public rewriteFoldersSection(document: IniDocument, foldersSection: IniSection, folders: string[]): void {
    const preserved = foldersSection.entries().filter(
      ({ key }) => !/^Folder \d+$/i.test(key) && !/^FolderEx \d+/i.test(key)
    );
    foldersSection.deleteMatching(/^Folder \d+$/i);
    foldersSection.deleteMatching(/^FolderEx \d+/i);
    preserved.forEach(({ key, value }) => foldersSection.set(key, value));

    const pathToId = new Map<string, number>();
    folders.forEach((folder, index) => {
      pathToId.set(folder.toLowerCase(), index);
      const basename = folder.includes('/') ? folder.slice(folder.lastIndexOf('/') + 1) : folder;
      foldersSection.set(`Folder ${index}`, quote(folder));
      foldersSection.set(`FolderEx ${index}`, quote(basename));
    });

    folders.forEach((folder, index) => {
      if (folder.includes('/')) {
        const parentPath = folder.slice(0, folder.lastIndexOf('/')).toLowerCase();
        const parentId = pathToId.get(parentPath);
        if (parentId !== undefined) {
          foldersSection.set(`FolderEx ${index} Parent`, String(parentId));
        }
      }
    });

    for (const section of document.sections.filter((s) => /^File \d{4}$/i.test(s.name))) {
      const rawFolder = unquote(section.get('Folder'));
      const normFolder = (!rawFolder || rawFolder === 'Not In A Folder') ? '' : normalizeLogicalFolder(rawFolder);
      if (normFolder) {
        const newId = pathToId.get(normFolder.toLowerCase());
        if (newId !== undefined) {
          section.set('Folder Id', String(newId));
        }
      } else {
        section.deleteMatching(/^Folder Id$/i);
      }
    }
  }

  public resequenceFileSections(document: IniDocument, fileSections: IniSection[]): void {
    const firstIndex = document.sections.findIndex((s) => /^File \d{4}$/i.test(s.name));
    document.sections.splice(0, document.sections.length, ...document.sections.filter((s) => !/^File \d{4}$/i.test(s.name)));
    fileSections.forEach((section, index) => {
      const newName = `File ${String(index + 1).padStart(4, '0')}`;
      section.name = newName;
      section.set('Res Id', String(index + 1));
    });
    if (firstIndex >= 0) {
      document.sections.splice(firstIndex, 0, ...fileSections);
    } else {
      const foldersIndex = document.sections.findIndex((s) => s.name.toLowerCase() === 'folders');
      if (foldersIndex >= 0) {
        document.sections.splice(foldersIndex, 0, ...fileSections);
      } else {
        document.sections.push(...fileSections);
      }
    }
    const header = document.getSection('Project Header');
    if (header) {
      header.set('Number of Files', String(fileSections.length));
    }
  }

  public findFolderIdByPath(foldersSection: IniSection, folderPath: string): number | undefined {
    const norm = normalizeLogicalFolder(folderPath).toLowerCase();
    for (const { key, value } of foldersSection.entries()) {
      const match = key.match(/^Folder (\d+)$/i);
      if (match) {
        const pathValue = normalizeLogicalFolder(unquote(value) ?? '').toLowerCase();
        if (pathValue === norm) {
          return Number(match[1]);
        }
      }
    }
    return undefined;
  }

  public ensureProjectFolder(document: IniDocument, folder: string): number {
    const normalized = normalizeLogicalFolder(folder);
    if (!normalized) {
      throw new Error('A non-empty CVI folder name is required.');
    }
    const foldersSection = document.ensureSection('Folders', 'Custom Build Configs');
    const existingId = this.findFolderIdByPath(foldersSection, normalized);
    if (existingId !== undefined) {
      return existingId;
    }

    let parentId: number | undefined;
    if (normalized.includes('/')) {
      const parentPath = normalized.slice(0, normalized.lastIndexOf('/'));
      parentId = this.ensureProjectFolder(document, parentPath);
    }

    const existingIds = foldersSection.entries()
      .filter(({ key }) => /^Folder \d+$/i.test(key))
      .map(({ key }) => Number(key.match(/\d+/)?.[0] ?? '0'));
    const nextId = existingIds.length > 0 ? Math.max(...existingIds) + 1 : 0;

    const basename = normalized.includes('/') ? normalized.slice(normalized.lastIndexOf('/') + 1) : normalized;
    foldersSection.set(`Folder ${nextId}`, quote(normalized));
    foldersSection.set(`FolderEx ${nextId}`, quote(basename));
    if (parentId !== undefined) {
      foldersSection.set(`FolderEx ${nextId} Parent`, String(parentId));
    }

    const lower = normalized.toLowerCase();
    if (lower === 'source files') foldersSection.deleteMatching(/^Source Files Folder Not Added Yet$/i);
    if (lower === 'include files') foldersSection.deleteMatching(/^Include Files Folder Not Added Yet$/i);
    if (lower === 'user interface files') foldersSection.deleteMatching(/^User Interface Files Folder Not Added Yet$/i);
    if (lower === 'library files') foldersSection.deleteMatching(/^Library Files Folder Not Added Yet$/i);
    if (lower === 'instrument files') foldersSection.deleteMatching(/^Instrument Files Folder Not Added Yet$/i);

    return nextId;
  }

  public setFileFolder(fileSection: IniSection, document: IniDocument, folderPath: string | undefined): void {
    const normalized = folderPath ? normalizeLogicalFolder(folderPath) : '';
    if (normalized && normalized.toLowerCase() !== 'not in a folder') {
      const folderId = this.ensureProjectFolder(document, normalized);
      fileSection.set('Folder', quote(normalized));
      fileSection.set('Folder Id', String(folderId));
    } else {
      fileSection.set('Folder', quote('Not In A Folder'));
      fileSection.delete('Folder Id');
    }
  }

  public requireProjectFileSection(projectPath: string, sectionName: string): { document: IniDocument; section: IniSection } {
    const document = IniDocument.parse(readText(projectPath));
    const section = document.getSection(sectionName);
    if (!section || !/^File \d{4}$/i.test(section.name)) {
      throw new Error(`CVI project file entry not found: ${sectionName}`);
    }
    return { document, section };
  }
}
