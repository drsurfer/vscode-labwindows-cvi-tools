import Module from 'module';
import { createMockVscode } from './mockVscode';

const mockVscode = createMockVscode();

// Intercept require('vscode') globally for unit tests
const originalLoad = (Module as any)._load;
(Module as any)._load = function (request: string, parent: any, isMain: boolean) {
  if (request === 'vscode') {
    return mockVscode;
  }
  return originalLoad.apply(this, arguments);
};

export { mockVscode };
