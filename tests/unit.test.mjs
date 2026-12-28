import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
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
  newWalkReport,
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
  walkBlockedMessage,
  walkFiles,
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

describe('walkFiles & walkBlockedMessage safety gate', () => {
  it('formats walkBlockedMessage for empty, unreadable, symlink, and combined reports', () => {
    assert.equal(walkBlockedMessage(null), null);
    assert.equal(walkBlockedMessage(newWalkReport()), null);

    const oneUnreadable = newWalkReport();
    oneUnreadable.unreadable.push({ dir: '/tmp/secret', code: 'EACCES' });
    assert.match(
      walkBlockedMessage(oneUnreadable),
      /refusing a clean result.*1 unlistable directory \(\/tmp\/secret\)/,
    );

    const twoUnreadable = newWalkReport();
    twoUnreadable.unreadable.push({ dir: '/tmp/a', code: 'EACCES' }, { dir: '/tmp/b', code: 'EACCES' });
    twoUnreadable.skippedLinks.push('/tmp/link.dispatch.md');
    const combined = walkBlockedMessage(twoUnreadable);
    assert.match(combined, /2 unlistable directories \(\/tmp\/a, \/tmp\/b\)/);
    assert.match(combined, /1 skipped symlink\(s\) \(\/tmp\/link\.dispatch\.md\)/);
    assert.match(combined, /; /);
  });

  it('walks matching files, skips node_modules/.git and symlinks, and blocks unreadable directories', () => {
    const work = mkdtempSync(join(tmpdir(), 'ss-walk-'));
    const locked = join(work, 'unreadable');
    const isNonRootPosix = process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0;

    try {
      const sub = join(work, 'nested');
      const nm = join(work, 'node_modules');
      const git = join(work, '.git');
      mkdirSync(sub, { recursive: true });
      mkdirSync(nm, { recursive: true });
      mkdirSync(git, { recursive: true });

      const cleanBody = '# d\n\n## Research grounding\n1. **F.** Huang et al. 2023 (arXiv:2310.01798). Impl.\n';
      const keepPath = join(sub, 'keep.dispatch.md');
      writeFileSync(keepPath, cleanBody);
      writeFileSync(join(nm, 'ignored.dispatch.md'), cleanBody);
      writeFileSync(join(git, 'ignored.dispatch.md'), cleanBody);
      writeFileSync(join(work, 'notes.txt'), 'not a dispatch');

      const report = newWalkReport();
      const found = walkFiles(work, /\.dispatch\.md$/i, undefined, report);
      assert.deepEqual(found, [keepPath]);
      assert.equal(walkBlockedMessage(report), null);

      const linkDir = join(work, 'links');
      mkdirSync(linkDir, { recursive: true });
      let symlinkCreated = false;
      try {
        symlinkSync(keepPath, join(linkDir, 'via.dispatch.md'));
        symlinkCreated = true;
      } catch (err) {
        if (!err || (err.code !== 'EPERM' && err.code !== 'ENOTSUP')) throw err;
      }
      if (symlinkCreated) {
        const linkReport = newWalkReport();
        const linkFiles = walkFiles(linkDir, /\.dispatch\.md$/i, undefined, linkReport);
        assert.deepEqual(linkFiles, []);
        assert.equal(linkReport.skippedLinks.length, 1);
        assert.match(walkBlockedMessage(linkReport), /1 skipped symlink\(s\)/);
      }

      if (isNonRootPosix) {
        mkdirSync(locked, { recursive: true });
        writeFileSync(join(locked, 'hidden.dispatch.md'), cleanBody);
        chmodSync(locked, 0o000);

        const blockedReport = newWalkReport();
        const files = walkFiles(locked, /\.dispatch\.md$/i, undefined, blockedReport);
        assert.deepEqual(files, []);
        assert.equal(blockedReport.unreadable.length, 1);
        assert.equal(blockedReport.unreadable[0].dir, locked);
        assert.equal(blockedReport.unreadable[0].code, 'EACCES');
        assert.match(walkBlockedMessage(blockedReport), /1 unlistable directory/);

        const lintRes = runCli(['lint', work]);
        assert.equal(lintRes.code, 1);
        assert.match(lintRes.stderr, /refusing a clean result/);
        assert.match(lintRes.stderr, /unlistable directory/);
      }
    } finally {
      if (isNonRootPosix && existsSync(locked)) {
        chmodSync(locked, 0o755);
      }
      rmSync(work, { recursive: true, force: true });
    }
  });
});

describe('requalify CLI safety contracts', () => {
  const DISPATCH = '# Demo\n\n## Research grounding\n1. **A finding.** Zhu et al. 2024 (arXiv:2402.15089). Implication.\n';

  it('emits structured JSON on requalify --check --json for red (exit 1) and clean (exit 0) corpora', () => {
    const work = mkdtempSync(join(tmpdir(), 'ss-req-json-'));
    try {
      const dispatchPath = join(work, 'demo.dispatch.md');
      writeFileSync(dispatchPath, DISPATCH);

      // Clean empty corpus (no sidecars yet) -> exit 0
      const emptyCheck = runCli(['requalify', '--check', '--json', work]);
      assert.equal(emptyCheck.code, 0, emptyCheck.stderr);
      assert.deepEqual(JSON.parse(emptyCheck.stdout), {
        ok: true,
        halts: [],
        resolved: 0,
        problems: [],
      });

      // Withdraw -> red exit 1 with structured halt details
      const wd = runCli(['withdraw', 'arXiv:2402.15089', '--reason', 'retracted', '--from', work]);
      assert.equal(wd.code, 0, wd.stderr);

      const redCheck = runCli(['requalify', '--check', '--json', work]);
      assert.equal(redCheck.code, 1);
      const redPayload = JSON.parse(redCheck.stdout);
      assert.equal(redPayload.ok, false);
      assert.equal(redPayload.resolved, 0);
      assert.deepEqual(redPayload.problems, []);
      assert.equal(redPayload.halts.length, 1);
      assert.equal(redPayload.halts[0].identifier, 'arxiv:2402.15089');
      assert.equal(redPayload.halts[0].reason, 'retracted');
      assert.deepEqual(redPayload.halts[0].findings, [1]);

      // Resolve -> clean exit 0 with resolved count incremented
      const res = runCli([
        'requalify',
        '--resolve',
        dispatchPath,
        'arXiv:2402.15089',
        '--mode',
        'regrounded',
        '--note',
        're-verified by independent runner',
      ]);
      assert.equal(res.code, 0, res.stderr);

      const cleanCheck = runCli(['requalify', '--check', '--json', work]);
      assert.equal(cleanCheck.code, 0, cleanCheck.stderr);
      assert.deepEqual(JSON.parse(cleanCheck.stdout), {
        ok: true,
        halts: [],
        resolved: 1,
        problems: [],
      });
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });

  it('refuses requalify --resolve with exit 1 when withdrawn_sha256 has been tampered with', () => {
    const work = mkdtempSync(join(tmpdir(), 'ss-req-tamper-'));
    try {
      const dispatchPath = join(work, 'demo.dispatch.md');
      const sidecarPath = join(work, 'demo.withdrawn.json');
      writeFileSync(dispatchPath, DISPATCH);

      const wd = runCli(['withdraw', 'arXiv:2402.15089', '--reason', 'misattributed', '--from', work]);
      assert.equal(wd.code, 0, wd.stderr);

      const sidecar = JSON.parse(readFileSync(sidecarPath, 'utf8'));
      sidecar.withdrawn_sha256 = 'sha256-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=';
      writeFileSync(sidecarPath, JSON.stringify(sidecar, null, 2));

      const res = runCli([
        'requalify',
        '--resolve',
        dispatchPath,
        'arXiv:2402.15089',
        '--mode',
        'regrounded',
        '--note',
        'attempting resolve on tampered sidecar',
      ]);
      assert.equal(res.code, 1);
      assert.match(res.stderr, /withdrawn_sha256 self-integrity mismatch/);
      assert.match(res.stderr, /Refusing to resolve it/);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });
});

describe('return & return --check CLI contracts', () => {
  it('captures valid lock, withdrawal sidecar, Step 5 numbers, and verifies drift detection', () => {
    const work = mkdtempSync(join(tmpdir(), 'ss-return-ok-'));
    try {
      const dispatchPath = join(work, 'demo.dispatch.md');
      const orchPath = join(work, 'demo.orchestration.json');
      const resultsJson = join(work, 'demo.results.json');
      const resultsMd = join(work, 'demo.results.md');

      const body = [
        '# Valid Dispatch',
        '',
        '## Research grounding',
        '1. **First finding.** Huang et al. 2023 (arXiv:2310.01798). Implication one.',
        '2. **Second finding.** Zhu et al. 2024 (arXiv:2402.15089). Implication two.',
        '',
        '## Step 5 — Architecture',
        '- Decision A uses finding 1 and finding 2.',
      ].join('\n');
      writeFileSync(dispatchPath, body);
      writeFileSync(
        orchPath,
        JSON.stringify({
          steps: [
            {
              question_id: 'Q1',
              resolved_model: 'claude-opus-4-8',
              prompt: 'P1',
              tool_schema: { type: 'object' },
            },
          ],
        }),
      );

      assert.equal(runCli(['lock', dispatchPath, '--from', orchPath]).code, 0);
      assert.equal(runCli(['withdraw', 'arXiv:2402.15089', '--reason', 'retracted', '--from', work]).code, 0);

      // Missing results before first `return` -> exit 2
      const beforeCheck = runCli(['return', '--check', dispatchPath]);
      assert.equal(beforeCheck.code, 2);
      assert.match(beforeCheck.stderr, /no results beside/);

      // Generate results -> exit 0
      const ret = runCli(['return', dispatchPath]);
      assert.equal(ret.code, 0, ret.stderr);
      assert.match(ret.stdout, /Kept record:/);

      const rec = JSON.parse(readFileSync(resultsJson, 'utf8'));
      const md = readFileSync(resultsMd, 'utf8');
      assert.equal(rec.schema, 'study-swarm.results/v1');
      assert.equal(rec.lint.ok, true);
      assert.deepEqual(rec.step5_finding_numbers, [1, 2]);
      assert.equal(rec.lock.present, true);
      assert.equal(rec.lock.schema, LOCK_SCHEMA);
      assert.match(rec.lock.lock_sha256, /^sha256-/);
      assert.deepEqual(rec.withdrawn, [
        { identifier: 'arxiv:2402.15089', status: 'withdrawn', reason: 'retracted' },
      ]);
      assert.ok(md.includes(`Lock \`${rec.lock.lock_sha256}\`.`));
      assert.ok(md.includes('Withdrawn:'));
      assert.ok(md.includes('- arxiv:2402.15089 — withdrawn (retracted)'));
      assert.ok(md.includes(rec.results_sha256));

      // Clean check -> exit 0
      const okCheck = runCli(['return', '--check', dispatchPath]);
      assert.equal(okCheck.code, 0, okCheck.stderr);
      assert.match(okCheck.stdout, /^ok demo\.results\.json: sha256-/);

      // Tampered markdown sheet -> drift exit 1
      writeFileSync(resultsMd, '# tampered sheet without hash\n');
      const mdDrift = runCli(['return', '--check', dispatchPath]);
      assert.equal(mdDrift.code, 1);
      assert.match(mdDrift.stderr, /results have drifted/);

      // Restore sheet, then mutate dispatch -> drift exit 1
      writeFileSync(resultsMd, md);
      writeFileSync(dispatchPath, body + '\nExtra line.\n');
      const dispatchDrift = runCli(['return', '--check', dispatchPath]);
      assert.equal(dispatchDrift.code, 1);
      assert.match(dispatchDrift.stderr, /results have drifted/);

      // Corrupt results.json -> exit 2
      writeFileSync(resultsJson, '{bad json');
      const corruptCheck = runCli(['return', '--check', dispatchPath]);
      assert.equal(corruptCheck.code, 2);
      assert.match(corruptCheck.stderr, /cannot read/);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });

  it('handles corrupt lock/withdrawn sidecars, lint problems, and usage errors in return', () => {
    const work = mkdtempSync(join(tmpdir(), 'ss-return-bad-'));
    try {
      const dispatchPath = join(work, 'broken.dispatch.md');
      const lockPath = join(work, 'broken.lock.json');
      const sidecarPath = join(work, 'broken.withdrawn.json');
      const resultsJson = join(work, 'broken.results.json');
      const resultsMd = join(work, 'broken.results.md');

      // Missing Research grounding section -> lint problems and zero findings
      writeFileSync(dispatchPath, '# Broken Dispatch\n\nNo grounding section here.\n');
      writeFileSync(lockPath, '{not valid json');
      writeFileSync(sidecarPath, '{not valid json');

      const ret = runCli(['return', dispatchPath]);
      assert.equal(ret.code, 0, ret.stderr);

      const rec = JSON.parse(readFileSync(resultsJson, 'utf8'));
      const md = readFileSync(resultsMd, 'utf8');
      assert.equal(rec.lint.ok, false);
      assert.ok(rec.lint.problems.length > 0);
      assert.deepEqual(rec.lock, { present: true, unreadable: true });
      assert.deepEqual(rec.withdrawn, [{ identifier: null, status: 'unreadable', reason: null }]);
      assert.ok(md.includes('Lint failed, 0 finding(s).'));
      assert.ok(md.includes('No lock beside this dispatch.'));
      assert.ok(md.includes('No numbered findings.'));
      assert.ok(md.includes('## Lint problems'));

      assert.equal(runCli(['return']).code, 2);
      assert.equal(runCli(['return', join(work, 'missing.dispatch.md')]).code, 2);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });
});
