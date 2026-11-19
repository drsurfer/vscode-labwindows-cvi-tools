import { test, describe } from 'node:test';
import * as assert from 'node:assert';
import '../setup';
import { parseResourceDump, formatBytes } from '../../model/cviResourceModel';

describe('CviResourceTrackerService Model Tests', () => {
  test('formats bytes properly into human-readable strings', () => {
    assert.strictEqual(formatBytes(500), '500 B');
    assert.strictEqual(formatBytes(2048), '2.0 KB');
    assert.strictEqual(formatBytes(1048576), '1.00 MB');
    assert.strictEqual(formatBytes(undefined), '');
  });

  test('parses real CVI native memory dump accurately', () => {
    const sampleDump = `
0x0000000004786B30 22180 (Memory) Block 0x0000000004786B30 of 100 bytes
   0: 0x00401320:29.1-29.30 (0x00401320)
0x0000000000645438 22180 (User interface) Panel 1 "Main Panel" from resource PANEL in "test.uir"
   0: 0x00401350:34.1-34.40 (0x00401350)
`;

    const snapshot = parseResourceDump(sampleDump);
    assert.strictEqual(snapshot.summary.totalCount, 2, 'Expected 2 items in snapshot');
    assert.strictEqual(snapshot.summary.memoryCount, 1, 'Expected 1 memory item');
    assert.strictEqual(snapshot.summary.uiCount, 1, 'Expected 1 UI panel item');
    assert.strictEqual(snapshot.totalBytes, 100, 'Expected 100 total allocated bytes');

    const memItem = snapshot.items.find(i => i.category === 'memory');
    assert.ok(memItem, 'Memory item should exist');
    assert.strictEqual(memItem.sizeBytes, 100);
    assert.strictEqual(memItem.id, '0x0000000004786B30');

    const uiItem = snapshot.items.find(i => i.category === 'ui');
    assert.ok(uiItem, 'UI item should exist');
    assert.strictEqual(uiItem.id, 'Panel 1');
  });

  test('ignores GDB infcall 65-byte internal path artifacts', () => {
    const dumpWithArtifact = `
0x0000000004786B30 22180 (Memory) Block 0x0000000004786B30 of 65 bytes
0x0000000004786C50 22180 (Memory) Block 0x0000000004786C50 of 256 bytes
`;
    const snapshot = parseResourceDump(dumpWithArtifact);
    assert.strictEqual(snapshot.summary.totalCount, 1, 'Should filter out unassigned 65-byte artifact');
    assert.strictEqual(snapshot.items[0].sizeBytes, 256);
  });

  test('ignores GDB infcall 51-byte internal path artifacts and compiler-aligned sizes without user origin', () => {
    const dumpWith51ByteArtifact = `
0x0000000004786B30 22180 (Memory) Block 0x0000000004786B30 of 51 bytes
0x0000000004786B40 22180 (Memory) Block 0x0000000004786B40 of 56 bytes
0x0000000004786B50 22180 (Memory) Block 0x0000000004786B50 of 512 bytes
0x0000000004786C50 22180 (Memory) Block 0x0000000004786C50 of 51 bytes
   0: 0x00401320:29.1-29.30 (0x00401320)
0x0000000004786C60 22180 (Memory) Block 0x0000000004786C60 of 1024 bytes
`;
    // Expected path length is 51 (50 chars + 1)
    const snapshot = parseResourceDump(dumpWith51ByteArtifact, undefined, undefined, 51);
    assert.strictEqual(snapshot.summary.totalCount, 2, 'Should keep legitimate 51-byte user allocation with callstack and 1024-byte block');
    assert.strictEqual(snapshot.items[0].sizeBytes, 51, 'User 51-byte allocation must be preserved');
    assert.ok(snapshot.items[0].callStack && snapshot.items[0].callStack.length > 0, 'User allocation has call stack');
    assert.strictEqual(snapshot.items[1].sizeBytes, 1024);
  });
});
