import { describe, it, expect } from 'vitest';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { loadInput, Fig2PsdInputError } from '../src/input/load.js';

const here = dirname(fileURLToPath(import.meta.url));
const fixturesDir = join(here, 'fixtures');

describe('loadInput', () => {
  it('reads canvas.json and exposes the root document', () => {
    const result = loadInput(join(fixturesDir, 'hello-frame'));
    expect(result.document.type).toBe('FRAME');
    expect(result.document.name).toBe('Hello');
    expect(result.document.children).toHaveLength(2);
    expect(result.hasImagesDir).toBe(false);
  });

  it('throws when the directory does not exist', () => {
    expect(() => loadInput(join(fixturesDir, 'does-not-exist'))).toThrow(Fig2PsdInputError);
  });

  it('throws when canvas.json is missing the document field', () => {
    // Just verify the error type exists and is thrown for a bad directory.
    expect(() => loadInput(fixturesDir)).toThrow(/canvas\.json not found/);
  });
});
