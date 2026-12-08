import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  LOCK_SCHEMA,
  WITHDRAWN_SCHEMA,
  authorOk,
  authorTokenOf,
  cleanIdent,
  firstHeading,
  headingLevel,
  jcs,
  jcsDigest,
  lintText,
  lockPathFor,
  normIdent,
  normText,
  orchPathFor,
  parseFlags,
  referencedNumbers,
  resultsPaths,
  sectionEnd,
  sentenceOf,
  sha256DigestOk,
  shQuote,
  sriText,
  staleSchema,
  step5Body,
  withdrawnPathFor,
} from '../bin/study-swarm.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');
const BIN = resolve(ROOT, 'bin/study-swarm.mjs');

function runCli(args, cwd = ROOT) {
  try {
    const stdout = execFileSync(process.execPath, [BIN, ...args], {
      cwd,
      encoding: 'utf8',
      stdio: 'pipe',
    });
    return { code: 0, stdout, stderr: '' };
  } catch (e) {
    return {
      code: e.status ?? 1,
      stdout: e.stdout?.toString() ?? '',
      stderr: e.stderr?.toString() ?? '',
    };
  }
}

describe('text normalization & hashing', () => {
  it('strips leading BOM, normalizes CRLF/CR to LF, and applies NFC', () => {
    assert.equal(normText('\uFEFFhello\r\nworld\r!'), 'hello\nworld\n!');
    assert.equal(normText('cafe\u0301'), 'caf\u00e9');
    assert.equal(normText(''), '');
  });

  it('enforces domain separation between text and JCS digests', () => {
    assert.notEqual(jcsDigest({}), sriText('{}'));
    assert.notEqual(jcsDigest('hello'), sriText('hello'));
    assert.ok(sha256DigestOk(jcsDigest({ b: 2, a: 1 })));
    assert.equal(jcsDigest({ b: 2, a: 1 }), jcsDigest({ a: 1, b: 2 }));
  });

  it('rejects non-finite numbers and unsupported types in JCS', () => {
    assert.throws(() => jcs(Number.NaN), /non-finite/);
    assert.throws(() => jcs(Number.POSITIVE_INFINITY), /non-finite/);
    assert.throws(() => jcs(undefined), /unsupported type/);
  });

  it('validates SRI sha256 digests strictly', () => {
    const valid = sriText('test');
    assert.equal(sha256DigestOk(valid), true);
    assert.equal(sha256DigestOk('sha256-abc'), false);
    assert.equal(sha256DigestOk('sha512-' + valid.slice(7)), false);
    assert.equal(sha256DigestOk('not-a-digest'), false);
  });
});

describe('identifier cleaning & normalization', () => {
  it('peels nested markdown wrappers', () => {
    assert.equal(cleanIdent('**<https://doi.org/10.1000/xyz182>**.'), 'https://doi.org/10.1000/xyz182');
  });

  it('canonicalizes arXiv, DOI, RFC, and generic URLs', () => {
    assert.equal(normIdent('https://arxiv.org/abs/2402.15089v2'), 'arxiv:2402.15089');
    assert.equal(normIdent('https://arxiv.org/pdf/2402.15089'), 'arxiv:2402.15089');
    assert.equal(normIdent('https://arxiv.org/html/2402.15089'), 'arxiv:2402.15089');
    assert.equal(normIdent('arXiv: 2402.15089'), 'arxiv:2402.15089');
    assert.equal(normIdent('https://dx.doi.org/10.1038/s41598-023-41032-5/'), 'doi:10.1038/s41598-023-41032-5');
    assert.equal(normIdent('RFC 8785'), 'rfc:8785');
    assert.equal(normIdent('https://example.com/Path/'), 'https://example.com/path');
  });
});

describe('quoting, flags, and path helpers', () => {
  it('escapes backslashes and quotes in shQuote', () => {
    assert.equal(shQuote('plain.md'), 'plain.md');
    assert.equal(shQuote('a b.md'), '"a b.md"');
    assert.equal(shQuote('dir\\file"name.md'), '"dir\\\\file\\"name.md"');
  });

  it('prevents prototype pollution in parseFlags', () => {
    const f = parseFlags(['--__proto__', '--reason', 'retracted', 'file.md'], new Set(['reason']));
    assert.equal(Object.getPrototypeOf(f), null);
    assert.equal(f.reason, 'retracted');
    assert.deepEqual(f._, ['file.md']);
    assert.equal(({}).polluted, undefined);
  });

  it('derives sibling artifact paths consistently', () => {
    assert.equal(lockPathFor('dir/demo.dispatch.md'), join('dir', 'demo.lock.json'));
    assert.equal(withdrawnPathFor('dir/demo.dispatch.md'), join('dir', 'demo.withdrawn.json'));
    assert.equal(orchPathFor('dir/demo.dispatch.md'), join('dir', 'demo.orchestration.json'));
    assert.deepEqual(resultsPaths('dir/demo.dispatch.md'), {
      md: join('dir', 'demo.results.md'),
      json: join('dir', 'demo.results.json'),
    });
  });

  it('reports stale schemas cleanly', () => {
    assert.equal(staleSchema({ schema: LOCK_SCHEMA }, LOCK_SCHEMA, 'lock', 'a.lock.json'), null);
    assert.match(
      staleSchema({ schema: 'dispatch.lock/v1' }, LOCK_SCHEMA, 'lock', 'a.lock.json'),
      /regenerate it/,
    );
    assert.match(
      staleSchema({ schema: 'dispatch.withdrawn/v1' }, WITHDRAWN_SCHEMA, 'sidecar', 'a.withdrawn.json'),
      /regenerate it/,
    );
  });
});

describe('linting & markdown helpers', () => {
  it('rejects bare stopwords before years and resists backtracking on long runs', () => {
    assert.equal(authorOk('**Title.** The 2024 (arXiv:2310.01798).'), false);
    assert.equal(authorOk('**Title.** Buçinca et al. 2024 (arXiv:2410.04253).'), true);
    const t0 = Date.now();
    const evil = 'Alpha and '.repeat(120) + 'Omega';
    assert.equal(authorOk(evil), false);
    assert.ok(Date.now() - t0 < 200, 'authorOk took too long on adversarial input');
  });

  it('extracts Step 5 connections, headings, and finding sentences', () => {
    const md = [
      '# **Main Title**',
      '',
      '## Research grounding',
      '1. **First finding.** Garcia-Molina et al. 2024 (arXiv:2401.00001). Implication.',
      '2. **Second finding.** Kim 2025 (RFC 8785). Implication.',
      '',
      '## Step 5 — Architecture',
      '- Choice A relies on Garcia and findings 1, 2.',
      '### Detail',
      'Still inside Step 5.',
      '',
      '## Appendix',
      'Outside Step 5.',
    ].join('\n');

    assert.equal(firstHeading(md), 'Main Title');
    assert.equal(sentenceOf(md, 1), 'First finding. Garcia-Molina et al. 2024 (arXiv:2401.00001). Implication.');
    const lines = md.split('\n');
    assert.equal(headingLevel(lines[6]), 2);
    assert.equal(sectionEnd(lines, 6), 11);
    const body = step5Body(lines);
    assert.ok(body.includes('Still inside Step 5.'));
    assert.ok(!body.includes('Outside Step 5.'));
    assert.deepEqual([...referencedNumbers(body)].sort((a, b) => a - b), [1, 2]);
    assert.equal(authorTokenOf('1. **First finding.** Garcia-Molina et al. 2024'), 'Garcia-Molina');
    assert.equal(lintText('test.dispatch.md', md, true).ok, true);
  });

  it('verifies shipped example locks and strict lint via real CLI', () => {
    const lockRes = runCli([
      'lock',
      '--verify',
      'examples/study-swarm-lock.dispatch.md',
      '--from',
      'examples/study-swarm-lock.orchestration.json',
    ]);
    assert.equal(lockRes.code, 0, lockRes.stderr);

    const lintRes = runCli(['lint', 'examples/study-swarm-self.dispatch.md']);
    assert.equal(lintRes.code, 0, lintRes.stderr);

    const work = mkdtempSync(join(tmpdir(), 'ss-unit-'));
    try {
      const newRes = runCli(['new', '../../escape'], work);
      assert.equal(newRes.code, 0, newRes.stderr);
      assert.equal(existsSync(join(work, '..-..-escape.dispatch.md')), true);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });
});
