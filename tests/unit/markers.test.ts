import { describe, expect, it } from 'vitest';
import { AgentHubError, EXIT_CODES } from '../../src/core/errors.js';
import {
  extractManagedBlock,
  MARKER_END,
  MARKER_START,
  normalizeLf,
  sha256,
  upsertManagedBlock,
} from '../../src/core/markers.js';

describe('markers core module', () => {
  describe('normalizeLf', () => {
    it('normalizes CRLF and CR to LF', () => {
      expect(normalizeLf('hello\r\nworld')).toBe('hello\nworld');
      expect(normalizeLf('hello\rworld')).toBe('hello\nworld');
      expect(normalizeLf('line1\r\nline2\rline3\nline4')).toBe('line1\nline2\nline3\nline4');
    });

    it('returns empty string when input is empty', () => {
      expect(normalizeLf('')).toBe('');
    });

    it('leaves text with pure LF unchanged', () => {
      const pureLf = 'foo\nbar\nbaz\n';
      expect(normalizeLf(pureLf)).toBe(pureLf);
    });
  });

  describe('sha256', () => {
    it('returns 64-character lowercase hex string', () => {
      const hash = sha256('test');
      expect(hash).toMatch(/^[0-9a-f]{64}$/);
    });

    it('normalizes line endings before hashing so CRLF and LF produce identical hashes', () => {
      const hashLf = sha256('line1\nline2\n');
      const hashCrlf = sha256('line1\r\nline2\r\n');
      expect(hashLf).toBe(hashCrlf);
    });
  });

  describe('extractManagedBlock', () => {
    it('returns found: false when content is empty or lacks markers', () => {
      const resultEmpty = extractManagedBlock('');
      expect(resultEmpty).toEqual({
        before: '',
        body: '',
        after: '',
        found: false,
        hash: '',
      });

      const resultNoMarker = extractManagedBlock('# Some user doc\nJust plain text');
      expect(resultNoMarker.found).toBe(false);
      expect(resultNoMarker.before).toBe('# Some user doc\nJust plain text');
      expect(resultNoMarker.hash).toBe('');
    });

    it('returns found: false when start marker is present but end marker is missing', () => {
      const partial = `header\n${MARKER_START}\nsome content without end`;
      const result = extractManagedBlock(partial);
      expect(result.found).toBe(false);
      expect(result.before).toBe(partial);
    });

    it('extracts managed block and calculates sha256 hash', () => {
      const raw = [
        '# User Header',
        'intro text',
        MARKER_START,
        '- rule 1',
        '- rule 2',
        MARKER_END,
        '## User Footer',
      ].join('\n');

      const extracted = extractManagedBlock(raw);
      expect(extracted.found).toBe(true);
      expect(extracted.before).toBe('# User Header\nintro text\n');
      expect(extracted.body).toBe('- rule 1\n- rule 2');
      expect(extracted.after).toBe('\n## User Footer');
      expect(extracted.hash).toBe(sha256('- rule 1\n- rule 2'));
    });

    it('handles markers with surrounding spaces or tabs on marker lines', () => {
      const content = `pre\n  ${MARKER_START}  \ncontent inside\n\t${MARKER_END}\t\npost`;
      const extracted = extractManagedBlock(content);
      expect(extracted.found).toBe(true);
      expect(extracted.body).toBe('content inside');
      expect(extracted.before).toBe('pre\n');
      expect(extracted.after).toBe('\npost');
    });

    it('supports custom start and end markers', () => {
      const customStart = '# BEGIN CUSTOM';
      const customEnd = '# END CUSTOM';
      const text = `user top\n${customStart}\ncustom managed body\n${customEnd}\nuser bottom`;

      const extracted = extractManagedBlock(text, customStart, customEnd);
      expect(extracted.found).toBe(true);
      expect(extracted.body).toBe('custom managed body');
      expect(extracted.before).toBe('user top\n');
      expect(extracted.after).toBe('\nuser bottom');
    });
  });

  describe('upsertManagedBlock', () => {
    it('appends managed block to empty document', () => {
      const updated = upsertManagedBlock('', 'managed body');
      expect(updated).toBe(`${MARKER_START}\nmanaged body\n${MARKER_END}\n`);
    });

    it('appends managed block to document without existing block and ensures newline boundary', () => {
      const withNewline = upsertManagedBlock('# Readme\n', 'line 1\nline 2');
      expect(withNewline).toBe(`# Readme\n${MARKER_START}\nline 1\nline 2\n${MARKER_END}\n`);

      const withoutNewline = upsertManagedBlock('# Readme', 'line 1');
      expect(withoutNewline).toBe(`# Readme\n${MARKER_START}\nline 1\n${MARKER_END}\n`);
    });

    it('updates existing block while strictly preserving user content before and after', () => {
      const initial = [
        '# User Header',
        'user comments 1',
        MARKER_START,
        'old body line 1',
        MARKER_END,
        '## User Footer',
        'manual notes',
      ].join('\n');

      const next = upsertManagedBlock(initial, 'new body line');
      expect(next).toBe(
        [
          '# User Header',
          'user comments 1',
          MARKER_START,
          'new body line',
          MARKER_END,
          '## User Footer',
          'manual notes',
        ].join('\n'),
      );
    });

    it('throws AgentHubError(CONFLICT, exitCode=3) when body contains marker literals', () => {
      expect(() => {
        upsertManagedBlock('', `illegal ${MARKER_START} in body`);
      }).toThrowError(AgentHubError);

      try {
        upsertManagedBlock('', `illegal ${MARKER_END} in body`);
      } catch (err) {
        expect(err).toBeInstanceOf(AgentHubError);
        const hubErr = err as AgentHubError;
        expect(hubErr.code).toBe('CONFLICT');
        expect(hubErr.exitCode).toBe(EXIT_CODES.CONFLICT);
        expect(hubErr.exitCode).toBe(3);
      }
    });

    it('updates successfully when expectedHash matches current block hash', () => {
      const body1 = 'managed rules v1';
      const initial = upsertManagedBlock('# Existing\n', body1);
      const extracted = extractManagedBlock(initial);
      expect(extracted.found).toBe(true);

      const updated = upsertManagedBlock(initial, 'managed rules v2', {
        expectedHash: extracted.hash,
      });

      const extracted2 = extractManagedBlock(updated);
      expect(extracted2.body).toBe('managed rules v2');
    });

    it('throws AgentHubError(CONFLICT, exitCode=3) when managed block was modified manually', () => {
      const initial = upsertManagedBlock('# Existing\n', 'original body');
      const expectedHash = sha256('original body');

      // User manually modifies the body inside markers
      const tampered = initial.replace('original body', 'tampered body by user');

      try {
        upsertManagedBlock(tampered, 'attempted automated update', {
          expectedHash,
        });
        expect.unreachable('Should have thrown CONFLICT error');
      } catch (err) {
        expect(err).toBeInstanceOf(AgentHubError);
        const hubErr = err as AgentHubError;
        expect(hubErr.code).toBe('CONFLICT');
        expect(hubErr.exitCode).toBe(3);
        expect(hubErr.message).toContain('Managed block was modified manually');
        expect(hubErr.hint).toBeDefined();
      }
    });

    it('overwrites manually modified block when force: true is specified', () => {
      const initial = upsertManagedBlock('# Existing\n', 'original body');
      const expectedHash = sha256('original body');
      const tampered = initial.replace('original body', 'tampered body by user');

      const forced = upsertManagedBlock(tampered, 'forced new body', {
        expectedHash,
        force: true,
      });

      const extracted = extractManagedBlock(forced);
      expect(extracted.found).toBe(true);
      expect(extracted.body).toBe('forced new body');
    });

    it('handles empty body updates and custom markers', () => {
      const customStart = '# BEGIN EXCLUDE';
      const customEnd = '# END EXCLUDE';

      const initial = upsertManagedBlock('', 'first entry', {
        startMarker: customStart,
        endMarker: customEnd,
      });

      const cleared = upsertManagedBlock(initial, '', {
        startMarker: customStart,
        endMarker: customEnd,
      });

      expect(cleared).toBe(`${customStart}\n${customEnd}\n`);
    });
  });
});
