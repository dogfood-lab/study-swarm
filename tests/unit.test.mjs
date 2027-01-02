import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
const { tmpdir } = os;
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  LOCK_SCHEMA,
  RESULTS_SCHEMA,
  WITHDRAWN_SCHEMA,
  authorOk,
  authorTokenOf,
  cleanIdent,
  firstHeading,
  headingLevel,
  jcs,
  jcsDigest,
  lintText,
  lockDigestBody,
  lockPathFor,
  newWalkReport,
  normIdent,
  normText,
  orchPathFor,
  parseFenceOpen,
  parseFlags,
  referencedNumbers,
  resultsPaths,
  scanFenceLines,
  sectionEnd,
  sentenceOf,
  sha256DigestOk,
  shQuote,
  sriText,
  staleSchema,
  step5Body,
  verifyLockObject,
  walkBlockedMessage,
  walkFiles,
  withdrawnPathFor,
} from '../bin/study-swarm.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');
const BIN = resolve(ROOT, 'bin/study-swarm.mjs');
const CLI_CONCURRENCY = Math.max(
  2,
  Math.min(typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length, 6),
);

function runCli(args, cwd = ROOT, input = undefined) {
  return new Promise((resolveRun) => {
    const child = execFile(
      process.execPath,
      [BIN, ...args],
      { cwd, encoding: 'utf8' },
      (err, stdout, stderr) => {
        if (!err) {
          resolveRun({ code: 0, stdout: stdout ?? '', stderr: stderr ?? '' });
          return;
        }
        resolveRun({
          code: typeof err.code === 'number' ? err.code : 1,
          stdout: stdout?.toString() ?? '',
          stderr: stderr?.toString() ?? '',
        });
      },
    );
    if (input !== undefined && child.stdin) {
      child.stdin.on('error', () => {});
      child.stdin.end(input);
    }
  });
}

async function runPool(items, worker, concurrency = CLI_CONCURRENCY) {
  const results = new Array(items.length);
  let next = 0;
  const count = Math.min(concurrency, items.length);
  await Promise.all(
    Array.from({ length: count }, async () => {
      while (next < items.length) {
        const idx = next++;
        results[idx] = await worker(items[idx], idx);
      }
    }),
  );
  return results;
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

  it('enforces strict option allowlist and prevents prototype pollution in parseFlags', () => {
    const opts = { reason: { type: 'string' }, json: { type: 'boolean' } };
    const f = parseFlags(['--reason', 'retracted', '--json', 'file.md'], opts);
    assert.equal(Object.getPrototypeOf(f), null);
    assert.equal(f.reason, 'retracted');
    assert.equal(f.json, true);
    assert.deepEqual(f._, ['file.md']);
    assert.equal(({}).polluted, undefined);

    assert.throws(() => parseFlags(['--__proto__', '--reason', 'retracted'], opts), /Unknown option/);
    assert.equal(({}).polluted, undefined);
    assert.throws(() => parseFlags(['--unknown'], opts), /Unknown option/);
    assert.throws(() => parseFlags(['--reason'], opts), /argument missing/);

    const helpLong = parseFlags(['--help'], opts);
    assert.equal(helpLong.help, true);
    const helpShort = parseFlags(['-h'], opts);
    assert.equal(helpShort.help, true);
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

  it('verifies shipped example locks and strict lint via real CLI', async () => {
    const work = mkdtempSync(join(tmpdir(), 'ss-unit-'));
    try {
      const [lockRes, lintRes, newRes] = await Promise.all([
        runCli([
          'lock',
          '--verify',
          'examples/study-swarm-lock.dispatch.md',
          '--from',
          'examples/study-swarm-lock.orchestration.json',
        ]),
        runCli(['lint', 'examples/study-swarm-self.dispatch.md']),
        runCli(['new', '../../escape'], work),
      ]);
      assert.equal(lockRes.code, 0, lockRes.stderr);
      assert.equal(lintRes.code, 0, lintRes.stderr);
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

  it('walks matching files, skips node_modules/.git and symlinks, and blocks unreadable directories', async () => {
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

        const lintRes = await runCli(['lint', work]);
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

describe('requalify CLI safety contracts', { concurrency: CLI_CONCURRENCY }, () => {
  const DISPATCH = '# Demo\n\n## Research grounding\n1. **A finding.** Zhu et al. 2024 (arXiv:2402.15089). Implication.\n';

  it('emits structured JSON on requalify --check --json for red (exit 1) and clean (exit 0) corpora', async () => {
    const work = mkdtempSync(join(tmpdir(), 'ss-req-json-'));
    try {
      const dispatchPath = join(work, 'demo.dispatch.md');
      writeFileSync(dispatchPath, DISPATCH);

      // Clean empty corpus (no sidecars yet) -> exit 0
      const emptyCheck = await runCli(['requalify', '--check', '--json', work]);
      assert.equal(emptyCheck.code, 0, emptyCheck.stderr);
      assert.deepEqual(JSON.parse(emptyCheck.stdout), {
        ok: true,
        halts: [],
        resolved: 0,
        problems: [],
      });

      // Withdraw -> red exit 1 with structured halt details
      const wd = await runCli(['withdraw', 'arXiv:2402.15089', '--reason', 'retracted', '--from', work]);
      assert.equal(wd.code, 0, wd.stderr);

      const redCheck = await runCli(['requalify', '--check', '--json', work]);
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
      const res = await runCli([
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

      const cleanCheck = await runCli(['requalify', '--check', '--json', work]);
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

  it('refuses requalify --resolve with exit 1 when withdrawn_sha256 has been tampered with', async () => {
    const work = mkdtempSync(join(tmpdir(), 'ss-req-tamper-'));
    try {
      const dispatchPath = join(work, 'demo.dispatch.md');
      const sidecarPath = join(work, 'demo.withdrawn.json');
      writeFileSync(dispatchPath, DISPATCH);

      const wd = await runCli(['withdraw', 'arXiv:2402.15089', '--reason', 'misattributed', '--from', work]);
      assert.equal(wd.code, 0, wd.stderr);

      const sidecar = JSON.parse(readFileSync(sidecarPath, 'utf8'));
      sidecar.withdrawn_sha256 = 'sha256-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=';
      writeFileSync(sidecarPath, JSON.stringify(sidecar, null, 2));

      const res = await runCli([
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

describe('return & return --check CLI contracts', { concurrency: CLI_CONCURRENCY }, () => {
  it('captures valid lock, withdrawal sidecar, Step 5 numbers, and verifies drift detection', async () => {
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

      const [lockRes, withdrawRes, beforeCheck] = await Promise.all([
        runCli(['lock', dispatchPath, '--from', orchPath]),
        runCli(['withdraw', 'arXiv:2402.15089', '--reason', 'retracted', '--from', work]),
        runCli(['return', '--check', dispatchPath]),
      ]);
      assert.equal(lockRes.code, 0);
      assert.equal(withdrawRes.code, 0);

      // Missing results before first `return` -> exit 2
      assert.equal(beforeCheck.code, 2);
      assert.match(beforeCheck.stderr, /no results beside/);

      // Generate results -> exit 0
      const ret = await runCli(['return', dispatchPath]);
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
      const okCheck = await runCli(['return', '--check', dispatchPath]);
      assert.equal(okCheck.code, 0, okCheck.stderr);
      assert.match(okCheck.stdout, /^ok demo\.results\.json: sha256-/);

      // Tampered markdown sheet -> drift exit 1
      writeFileSync(resultsMd, '# tampered sheet without hash\n');
      const mdDrift = await runCli(['return', '--check', dispatchPath]);
      assert.equal(mdDrift.code, 1);
      assert.match(mdDrift.stderr, /results have drifted/);

      // Restore sheet, then mutate dispatch -> drift exit 1
      writeFileSync(resultsMd, md);
      writeFileSync(dispatchPath, body + '\nExtra line.\n');
      const dispatchDrift = await runCli(['return', '--check', dispatchPath]);
      assert.equal(dispatchDrift.code, 1);
      assert.match(dispatchDrift.stderr, /results have drifted/);

      // Corrupt results.json -> exit 2
      writeFileSync(resultsJson, '{bad json');
      const corruptCheck = await runCli(['return', '--check', dispatchPath]);
      assert.equal(corruptCheck.code, 2);
      assert.match(corruptCheck.stderr, /cannot read/);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });

  it('handles corrupt lock/withdrawn sidecars, lint problems, and usage errors in return', async () => {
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

      const [ret, noArgRes, missingRes] = await Promise.all([
        runCli(['return', dispatchPath]),
        runCli(['return']),
        runCli(['return', join(work, 'missing.dispatch.md')]),
      ]);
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

      assert.equal(noArgRes.code, 2);
      assert.equal(missingRes.code, 2);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });
});

describe('strict CLI flag parsing and --help interception', { concurrency: CLI_CONCURRENCY }, () => {
  it('intercepts --help and -h on every subcommand with exit 0 and no filesystem writes', async () => {
    const work = mkdtempSync(join(tmpdir(), 'ss-help-'));
    try {
      const subcommands = ['protocol', 'new', 'lint', 'return', 'lock', 'withdraw', 'requalify'];
      const cases = subcommands.flatMap((cmd) => ['--help', '-h'].map((flag) => ({ cmd, flag })));
      const results = await runPool(cases, async ({ cmd, flag }) => ({
        cmd,
        flag,
        res: await runCli([cmd, flag], work),
      }));
      for (const { cmd, flag, res } of results) {
        assert.equal(res.code, 0, `${cmd} ${flag} failed: ${res.stderr}`);
        assert.match(res.stdout, /USAGE/);
      }
      assert.deepEqual(readdirSync(work), [], 'help flags mutated cwd');
      assert.equal(existsSync(join(work, '--help.dispatch.md')), false);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });

  it('rejects unknown flags, trailing value flags, extra positionals, and conflicting modes with exit 2 and no cwd writes', async () => {
    const work = mkdtempSync(join(tmpdir(), 'ss-strict-cli-'));
    try {
      const dispatch = join(work, 'sample.dispatch.md');
      writeFileSync(
        dispatch,
        '# Sample\n\n## Research grounding\n1. **Finding.** Huang et al. 2023 (arXiv:2310.01798). Implication.\n',
      );
      const before = readdirSync(work).sort();

      const cases = [
        ['protocol', '--unknown-flag'],
        ['protocol', 'extra-arg'],
        ['new', '--unknown-flag'],
        ['new', 'one', 'two'],
        ['lint', '--unknown-flag', dispatch],
        ['return', '--unknown-flag'],
        ['return', dispatch, '--unknown-flag'],
        ['return', dispatch, 'extra.dispatch.md'],
        ['lock', '--init', '--verify', dispatch],
        ['lock', '--init', dispatch, '--from', 'orch.json'],
        ['lock', dispatch, '--from'],
        ['lock', dispatch, 'extra.md', '--from', 'orch.json'],
        ['lock', '--unknown-flag', dispatch],
        ['withdraw', 'arXiv:2310.01798', '--reason', 'other', '--from'],
        ['withdraw', 'arXiv:2310.01798', '--reason', 'other', '--unknown-flag'],
        ['withdraw', 'arXiv:2310.01798', 'extra-arg', '--reason', 'other'],
        ['requalify', '--check', '--unknown-flag'],
        ['requalify', '--check', '--status'],
        ['requalify', '--check', '--resolve', work],
        ['requalify', '--status', '--resolve', work],
        ['requalify', '--check', work, '--mode', 'removed'],
        ['requalify', '--status', work, '--note', 'attestation'],
        ['requalify', '--resolve', dispatch, 'arXiv:2310.01798', '--mode', 'removed', '--json'],
        ['requalify', '--check', work, 'extra-dir'],
      ];

      const results = await runPool(cases, async (argv) => ({
        argv,
        res: await runCli(argv, work),
      }));
      for (const { argv, res } of results) {
        assert.equal(res.code, 2, `expected exit 2 for [${argv.join(' ')}], got ${res.code} (stdout=${res.stdout}, stderr=${res.stderr})`);
        assert.ok(res.stderr.trim().length > 0, `expected actionable stderr for [${argv.join(' ')}]`);
      }
      assert.deepEqual(readdirSync(work).sort(), before, 'cwd mutated on rejected commands');
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });

  it('preserves "-" as the stdin path token in lint', async () => {
    const clean = '# Stdin\n\n## Research grounding\n1. **Finding.** Huang et al. 2023 (arXiv:2310.01798). Implication.\n';
    const res = await runCli(['lint', '--json', '-'], ROOT, clean);
    assert.equal(res.code, 0, res.stderr);
    const parsed = JSON.parse(res.stdout);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.file, '<stdin>');
    assert.equal(parsed.findingCount, 1);
  });
});

describe('version-decoupled locks and explicit drift reporting', { concurrency: CLI_CONCURRENCY }, () => {
  it('excludes study_swarm_version from lock_sha256 and verifies cross-version locks cleanly', async () => {
    const work = mkdtempSync(join(tmpdir(), 'ss-lock-ver-'));
    try {
      const dispatch = join(work, 'demo.dispatch.md');
      const orchPath = join(work, 'demo.orchestration.json');
      const lockPath = join(work, 'demo.lock.json');
      writeFileSync(dispatch, '# Demo\n\n## Research grounding\n1. **F.** Huang et al. 2023 (arXiv:2310.01798). Impl.\n');
      const orch = {
        steps: [
          {
            question_id: 'Q1',
            resolved_model: 'claude-opus-4-8',
            prompt: 'PROMPT ONE',
            tool_schema: { type: 'object' },
            schema_dialect: 'https://json-schema.org/draft/2020-12/schema',
            params: { effort: 'high' },
          },
        ],
        verification: { runner: 'roleos verify-citations', receipt_id: 'r-1' },
      };
      writeFileSync(orchPath, JSON.stringify(orch));

      const createRes = await runCli(['lock', dispatch, '--from', orchPath], work);
      assert.equal(createRes.code, 0, createRes.stderr);

      const lock = JSON.parse(readFileSync(lockPath, 'utf8'));
      assert.equal(lock.lock_sha256, jcsDigest(lockDigestBody(lock)));

      // Simulate a lock created under an earlier patch version (2.1.0 -> verified under 2.1.1)
      const crossVer = { ...lock, study_swarm_version: '2.1.0' };
      writeFileSync(lockPath, JSON.stringify(crossVer, null, 2) + '\n');
      const [verifyCross, verifySelf] = await Promise.all([
        runCli(['lock', '--verify', dispatch, '--from', orchPath], work),
        runCli(['lock', '--verify', dispatch], work),
      ]);
      assert.equal(verifyCross.code, 0, verifyCross.stderr);
      assert.equal(verifySelf.code, 0, verifySelf.stderr);

      // Simulate a legacy pre-fix lock where study_swarm_version: "2.1.0" WAS hashed into lock_sha256
      const { lock_sha256: _omit, ...legacyBody } = { ...lock, study_swarm_version: '2.1.0' };
      const legacyLock = { ...legacyBody, lock_sha256: jcsDigest(legacyBody) };
      assert.notEqual(legacyLock.lock_sha256, lock.lock_sha256);
      writeFileSync(lockPath, JSON.stringify(legacyLock, null, 2) + '\n');
      const verifyLegacy = await runCli(['lock', '--verify', dispatch, '--from', orchPath], work);
      assert.equal(verifyLegacy.code, 0, verifyLegacy.stderr);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });

  it('surfaces verification, params, schema_dialect, and unexpected field mismatches explicitly', async () => {
    const work = mkdtempSync(join(tmpdir(), 'ss-lock-drift-'));
    try {
      const dispatch = join(work, 'demo.dispatch.md');
      const orchPath = join(work, 'demo.orchestration.json');
      const lockPath = join(work, 'demo.lock.json');
      writeFileSync(dispatch, '# Demo\n\n## Research grounding\n1. **F.** Huang et al. 2023 (arXiv:2310.01798). Impl.\n');
      const orch = {
        steps: [
          {
            question_id: 'Q1',
            resolved_model: 'claude-opus-4-8',
            prompt: 'PROMPT ONE',
            tool_schema: { type: 'object' },
            schema_dialect: 'https://json-schema.org/draft/2020-12/schema',
            params: { effort: 'high' },
          },
        ],
        verification: { runner: 'roleos verify-citations', receipt_id: 'r-1' },
      };
      writeFileSync(orchPath, JSON.stringify(orch));
      assert.equal((await runCli(['lock', dispatch, '--from', orchPath], work)).code, 0);

      const stored = JSON.parse(readFileSync(lockPath, 'utf8'));
      stored.verification.receipt_id = 'r-tampered';
      stored.steps[0].params = { effort: 'low' };
      stored.steps[0].schema_dialect = 'https://json-schema.org/draft/2019-09/schema';
      stored.unexpected_extra = 'injected';
      stored.lock_sha256 = jcsDigest(lockDigestBody(stored));
      writeFileSync(lockPath, JSON.stringify(stored, null, 2) + '\n');

      const problems = verifyLockObject(dispatch, lockPath, orch);
      assert.ok(problems.some((p) => p.includes('verification drift')), `expected verification drift in: ${problems}`);
      assert.ok(problems.some((p) => p.includes('steps[0].params drift')), `expected params drift in: ${problems}`);
      assert.ok(problems.some((p) => p.includes('steps[0].schema_dialect drift')), `expected schema_dialect drift in: ${problems}`);
      assert.ok(problems.some((p) => p.includes('unexpected_extra drift: unexpected field in lock')), `expected unexpected_extra drift in: ${problems}`);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });
});

describe('fence-aware markdown scanner', () => {
  it('ignores # comments inside backtick, tilde, and nested fences in Research grounding, firstHeading, and Step 5', async () => {
    const md = [
      '```bash',
      '# Leading fenced comment should not be firstHeading',
      '```',
      '# Real Dispatch Title',
      '',
      '## Step 3 — Research grounding',
      '1. **First finding.** Huang et al. 2023 (arXiv:2310.01798). Implication.',
      '',
      '```bash',
      '# bash comment inside triple-backtick fence',
      '## fake heading inside backtick fence',
      'echo "ok"',
      '```',
      '',
      '2. **Second finding.** Kim 2025 (arXiv:2506.07962). Implication.',
      '',
      '~~~bash',
      '# bash comment inside triple-tilde fence',
      '```',
      '~~~',
      '',
      '3. **Third finding.** Buçinca et al. 2024 (arXiv:2410.04253). Implication.',
      '',
      '````markdown',
      '```bash',
      '# nested fence comment',
      '```',
      '## Step 5 — Fake Architecture inside fence',
      '````',
      '',
      '4. **Fourth finding.** Cooper et al. 2008 (RFC 5280). Implication.',
      '',
      '## Step 5 — Architecture',
      '```sh',
      '# comment inside Step 5 should not end Step 5',
      '```',
      '- Uses findings 1, 2, 3, and 4.',
    ].join('\n');

    assert.equal(firstHeading(md), 'Real Dispatch Title');
    assert.equal(parseFenceOpen('```inline```'), null);

    const lines = md.split('\n');
    const rgIdx = lines.findIndex((l) => l.includes('Research grounding'));
    const s5Idx = lines.findIndex((l) => l === '## Step 5 — Architecture');
    assert.equal(sectionEnd(lines, rgIdx), s5Idx);

    const body = step5Body(lines);
    assert.ok(body.includes('Uses findings 1, 2, 3, and 4.'));

    const res = lintText('fenced.dispatch.md', md, true);
    assert.equal(res.ok, true, JSON.stringify(res.problems));
    assert.equal(res.findingCount, 4);
    assert.deepEqual(res.findings.map((f) => f.finding), [1, 2, 3, 4]);
    assert.equal(res.problems.some((p) => p.rule === 'unclosed-fence'), false);

    // Also verify via real CLI for both `lint --json` and `return`
    const work = mkdtempSync(join(tmpdir(), 'ss-fence-cli-'));
    try {
      const dp = join(work, 'fenced.dispatch.md');
      writeFileSync(dp, md);
      const [lintRes, retRes] = await Promise.all([
        runCli(['lint', '--json', '--strict', dp], work),
        runCli(['return', dp], work),
      ]);
      assert.equal(lintRes.code, 0, lintRes.stderr || lintRes.stdout);
      const lintJson = JSON.parse(lintRes.stdout);
      assert.equal(lintJson.ok, true);
      assert.equal(lintJson.findingCount, 4);

      assert.equal(retRes.code, 0, retRes.stderr);
      const kept = JSON.parse(readFileSync(join(work, 'fenced.results.json'), 'utf8'));
      assert.equal(kept.title, 'Real Dispatch Title');
      assert.equal(kept.findings.length, 4);
      assert.deepEqual(kept.step5_finding_numbers, [1, 2, 3, 4]);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });

  it('tracks unclosed fence state accurately in scanFenceLines', () => {
    assert.equal(scanFenceLines(['```js', 'const x = 1;', '```'], () => {}).unclosed, false);
    assert.equal(scanFenceLines(['````md', '```', 'still open'], () => {}).unclosed, true);
    assert.equal(scanFenceLines(['~~~sh', '```', '~~~'], () => {}).unclosed, false);
    assert.equal(scanFenceLines(['```sh', '~~~'], () => {}).unclosed, true);
  });
});
describe('return --check integrity & Step 3 finding extraction', { concurrency: CLI_CONCURRENCY }, () => {
  it('sentenceOf extracts only from Step 3 Research grounding outside fenced code blocks', () => {
    const md = [
      '# Demo',
      '',
      '## Step 1 — Load-bearing questions',
      '1. This is Step 1 Question 1 and must NOT be extracted as a finding.',
      '',
      '## Step 3 — Research grounding',
      '```markdown',
      '1. Fenced example line must be ignored.',
      '```',
      '1. **Real Step 3 finding.** Huang et al. 2023 (arXiv:2310.01798). Implication.',
      '',
      '## Step 5 — Architecture',
      '1. Step 5 numbered item must be ignored.',
    ].join('\n');

    assert.equal(
      sentenceOf(md, 1),
      'Real Step 3 finding. Huang et al. 2023 (arXiv:2310.01798). Implication.',
    );
    assert.equal(sentenceOf('# No grounding section\n1. Just a question.\n', 1), '');
  });

  it('populates findings[0].line on examples/study-swarm-self.dispatch.md with Step 3 finding text', async () => {
    const work = mkdtempSync(join(tmpdir(), 'ss-return-self-'));
    try {
      const dispatch = join(work, 'study-swarm-self.dispatch.md');
      copyFileSync(resolve(ROOT, 'examples/study-swarm-self.dispatch.md'), dispatch);
      const res = await runCli(['return', dispatch], work);
      assert.equal(res.code, 0, res.stderr);
      const rec = JSON.parse(readFileSync(join(work, 'study-swarm-self.results.json'), 'utf8'));
      assert.equal(rec.schema, RESULTS_SCHEMA);
      assert.equal(rec.findings[0].identifier, 'arXiv:2310.01798');
      assert.match(rec.findings[0].line, /LLMs struggle to self-correct/);
      assert.doesNotMatch(rec.findings[0].line, /When an LLM makes a substantial design call/);
      assert.equal((await runCli(['return', '--check', dispatch], work)).code, 0);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });

  it('rejects tampered .results.json, rewritten .results.md, stale schema, and non-object JSON', async () => {
    const work = mkdtempSync(join(tmpdir(), 'ss-return-tamper-'));
    try {
      const dispatch = join(work, 'demo.dispatch.md');
      const dispatchBody =
        '# Demo\n\n## Step 3 — Research grounding\n1. **A real finding.** Huang et al. 2023 (arXiv:2310.01798). Implication.\n';
      writeFileSync(dispatch, dispatchBody);
      assert.equal((await runCli(['return', dispatch], work)).code, 0);
      const jsonPath = join(work, 'demo.results.json');
      const mdPath = join(work, 'demo.results.md');
      const origJson = readFileSync(jsonPath, 'utf8');
      const origMd = readFileSync(mdPath, 'utf8');

      // Run all independent tamper/schema/non-object check variants concurrently in isolated subdirs.
      const tampered = JSON.parse(origJson);
      tampered.title = 'Tampered Title';
      const tamperedMd = origMd.replace('# Demo', '# Rewritten Sheet');
      assert.ok(tamperedMd.includes(JSON.parse(origJson).results_sha256));
      const stale = JSON.parse(origJson);
      stale.schema = 'study-swarm.results/v0';

      const checkCases = [
        { name: 'tamper-json', json: JSON.stringify(tampered, null, 2) + '\n', md: origMd },
        { name: 'tamper-md', json: origJson, md: tamperedMd },
        { name: 'crlf-md', json: origJson, md: origMd.replace(/\n/g, '\r\n') },
        { name: 'stale-schema', json: JSON.stringify(stale, null, 2) + '\n', md: origMd },
        ...['null', '[]', '42', '"hello"', 'true'].map((payload, idx) => ({
          name: `bad-${idx}`,
          payload,
          json: payload,
          md: origMd,
        })),
      ];

      const results = await runPool(checkCases, async (c) => {
        const dir = join(work, c.name);
        mkdirSync(dir, { recursive: true });
        const dp = join(dir, 'demo.dispatch.md');
        writeFileSync(dp, dispatchBody);
        writeFileSync(join(dir, 'demo.results.json'), c.json);
        writeFileSync(join(dir, 'demo.results.md'), c.md);
        return { ...c, res: await runCli(['return', '--check', dp], dir) };
      });

      const byName = Object.fromEntries(results.map((r) => [r.name, r]));
      // 1) Tampered .results.json body with unchanged results_sha256 -> exit 1
      assert.equal(byName['tamper-json'].res.code, 1);
      assert.match(byName['tamper-json'].res.stderr, /self-integrity mismatch/);
      // 2) Rewritten .results.md body while keeping results_sha256 -> exit 1
      assert.equal(byName['tamper-md'].res.code, 1);
      assert.match(byName['tamper-md'].res.stderr, /drifted/);
      // CRLF line endings in .results.md remain valid (normText invariance)
      assert.equal(byName['crlf-md'].res.code, 0);
      // 3) Stale schema in .results.json -> exit 1 with regenerate message
      assert.equal(byName['stale-schema'].res.code, 1);
      assert.match(byName['stale-schema'].res.stderr, /regenerate it/);
      assert.doesNotMatch(byName['stale-schema'].res.stderr, /self-integrity mismatch/);
      // 4) Non-object JSON values (null, array, scalar) -> exit 1, clear error, no TypeError
      for (const r of results.filter((x) => x.payload !== undefined)) {
        assert.equal(r.res.code, 1, `expected exit 1 for ${r.payload}`);
        assert.match(r.res.stderr, /not a JSON object/);
        assert.doesNotMatch(r.res.stderr, /TypeError|Cannot read properties/);
      }
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });
});

describe('sidecar schema, self-integrity, and type guards', { concurrency: CLI_CONCURRENCY }, () => {
  const DISPATCH = '# Demo\n\n## Step 3 — Research grounding\n1. **Finding.** Zhu et al. 2024 (arXiv:2402.15089). Implication.\n';

  function signSidecar(body) {
    const { withdrawn_sha256: _omit, ...rest } = body;
    return { ...rest, withdrawn_sha256: jcsDigest(rest) };
  }

  it('requalify --check and --status report non-array withdrawals and findings without crashing and continue corpus walk', async () => {
    const work = mkdtempSync(join(tmpdir(), 'ss-sidecar-types-'));
    try {
      const corpus = join(work, 'corpus');
      mkdirSync(corpus, { recursive: true });
      // Valid dispatch + sidecar to prove corpus walk continues past malformed sidecars
      writeFileSync(join(corpus, 'z-good.dispatch.md'), DISPATCH);
      assert.equal((await runCli(['withdraw', 'arXiv:2402.15089', '--reason', 'retracted', '--from', corpus], work)).code, 0);

      // Malformed sidecar 1: withdrawals: 42
      writeFileSync(
        join(corpus, 'a-bad-withdrawals.withdrawn.json'),
        JSON.stringify(signSidecar({
          schema: WITHDRAWN_SCHEMA,
          dispatch: 'a-bad-withdrawals.dispatch.md',
          withdrawals: 42,
          audit_trail: [],
        })),
      );
      // Malformed sidecar 2: findings: 42
      writeFileSync(
        join(corpus, 'b-bad-findings.withdrawn.json'),
        JSON.stringify(signSidecar({
          schema: WITHDRAWN_SCHEMA,
          dispatch: 'b-bad-findings.dispatch.md',
          withdrawals: [{ identifier: 'arxiv:2402.15089', reason: 'retracted', status: 'withdrawn', findings: 42 }],
          audit_trail: [],
        })),
      );

      // requalify --check and --status (JSON and text) in parallel
      const [checkJson, checkText, statusJson, statusText] = await Promise.all([
        runCli(['requalify', '--check', corpus, '--json'], work),
        runCli(['requalify', '--check', corpus], work),
        runCli(['requalify', '--status', corpus, '--json'], work),
        runCli(['requalify', '--status', corpus], work),
      ]);

      assert.equal(checkJson.code, 1);
      assert.doesNotMatch(checkJson.stderr, /TypeError/);
      const parsedCheck = JSON.parse(checkJson.stdout);
      assert.equal(parsedCheck.ok, false);
      assert.ok(parsedCheck.problems.some((p) => /a-bad-withdrawals\.withdrawn\.json.*withdrawals is not an array/.test(p)));
      assert.ok(parsedCheck.problems.some((p) => /b-bad-findings\.withdrawn\.json.*non-array findings/.test(p)));
      assert.ok(parsedCheck.halts.some((h) => /z-good\.dispatch\.md/.test(h.dispatch)));

      assert.equal(checkText.code, 1);
      assert.doesNotMatch(checkText.stderr, /TypeError|not a function/);

      assert.equal(statusJson.code, 0, statusJson.stderr);
      const parsedStatus = JSON.parse(statusJson.stdout);
      assert.ok(parsedStatus.problems.some((p) => /a-bad-withdrawals\.withdrawn\.json.*withdrawals is not an array/.test(p)));
      assert.ok(parsedStatus.problems.some((p) => /b-bad-findings\.withdrawn\.json.*non-array findings/.test(p)));
      assert.ok(parsedStatus.dispatches.some((d) => /z-good\.dispatch\.md/.test(d.dispatch)));

      assert.equal(statusText.code, 0);
      assert.match(statusText.stderr, /withdrawals is not an array/);
      assert.match(statusText.stderr, /non-array findings/);
      assert.doesNotMatch(statusText.stderr, /TypeError|not a function/);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });

  it('withdraw, requalify --resolve, and requalify --status report stale v1 sidecar as regenerate rather than hand-edit', async () => {
    const work = mkdtempSync(join(tmpdir(), 'ss-sidecar-v1-'));
    try {
      const corpus = join(work, 'corpus');
      mkdirSync(corpus, { recursive: true });
      const dispatch = join(corpus, 'a.dispatch.md');
      writeFileSync(dispatch, DISPATCH);
      assert.equal((await runCli(['withdraw', 'arXiv:2402.15089', '--reason', 'retracted', '--from', corpus], work)).code, 0);
      const scPath = join(corpus, 'a.withdrawn.json');
      const v1 = JSON.parse(readFileSync(scPath, 'utf8'));
      v1.schema = 'dispatch.withdrawn/v1';
      writeFileSync(scPath, JSON.stringify(v1, null, 2) + '\n');

      const [wRes, rRes, sJson, sText] = await Promise.all([
        runCli(['withdraw', 'arXiv:2402.15089', '--reason', 'retracted', '--from', corpus], work),
        runCli(['requalify', '--resolve', dispatch, 'arXiv:2402.15089', '--mode', 'regrounded', '--note', 'ok'], work),
        runCli(['requalify', '--status', corpus, '--json'], work),
        runCli(['requalify', '--status', corpus], work),
      ]);

      assert.equal(wRes.code, 1);
      assert.match(wRes.stderr, /regenerate it/);
      assert.doesNotMatch(wRes.stderr, /hand-edited/);

      assert.equal(rRes.code, 1);
      assert.match(rRes.stderr, /regenerate it/);
      assert.doesNotMatch(rRes.stderr, /hand-edited/);

      assert.equal(sJson.code, 0);
      const parsed = JSON.parse(sJson.stdout);
      assert.ok(parsed.problems.some((p) => /regenerate it/.test(p)));
      assert.ok(!parsed.problems.some((p) => /hand-edited/.test(p)));

      assert.equal(sText.code, 0);
      assert.match(sText.stderr, /regenerate it/);
      assert.doesNotMatch(sText.stderr, /hand-edited/);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });

  it('requalify --status flags hand-edited sidecars in problems while exiting 0', async () => {
    const work = mkdtempSync(join(tmpdir(), 'ss-status-tamper-'));
    try {
      const corpus = join(work, 'corpus');
      mkdirSync(corpus, { recursive: true });
      writeFileSync(join(corpus, 'a.dispatch.md'), DISPATCH);
      assert.equal((await runCli(['withdraw', 'arXiv:2402.15089', '--reason', 'retracted', '--from', corpus], work)).code, 0);
      const scPath = join(corpus, 'a.withdrawn.json');
      const sc = JSON.parse(readFileSync(scPath, 'utf8'));
      sc.withdrawals[0].status = 'resolved';
      writeFileSync(scPath, JSON.stringify(sc, null, 2) + '\n');

      const [sJson, sText] = await Promise.all([
        runCli(['requalify', '--status', corpus, '--json'], work),
        runCli(['requalify', '--status', corpus], work),
      ]);
      assert.equal(sJson.code, 0);
      const parsed = JSON.parse(sJson.stdout);
      assert.ok(parsed.problems.some((p) => /withdrawn_sha256 self-integrity mismatch/.test(p)));

      assert.equal(sText.code, 0);
      assert.match(sText.stderr, /withdrawn_sha256 self-integrity mismatch/);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });

  it('withdraw and requalify --resolve reject non-array withdrawals or audit_trail before mutating', async () => {
    const work = mkdtempSync(join(tmpdir(), 'ss-mutate-guard-'));
    try {
      const corpus1 = join(work, 'corpus1');
      const corpus2 = join(work, 'corpus2');
      mkdirSync(corpus1, { recursive: true });
      mkdirSync(corpus2, { recursive: true });
      const dispatch1 = join(corpus1, 'a.dispatch.md');
      const dispatch2 = join(corpus2, 'a.dispatch.md');
      writeFileSync(dispatch1, DISPATCH);
      writeFileSync(dispatch2, DISPATCH);

      // Case 1: non-array withdrawals with valid withdrawn_sha256
      writeFileSync(
        join(corpus1, 'a.withdrawn.json'),
        JSON.stringify(signSidecar({
          schema: WITHDRAWN_SCHEMA,
          dispatch: 'a.dispatch.md',
          version: 1,
          withdrawals: 42,
          audit_trail: [],
        })),
      );
      // Case 2: non-array audit_trail with valid withdrawn_sha256
      writeFileSync(
        join(corpus2, 'a.withdrawn.json'),
        JSON.stringify(signSidecar({
          schema: WITHDRAWN_SCHEMA,
          dispatch: 'a.dispatch.md',
          version: 1,
          withdrawals: [{ identifier: 'arxiv:2402.15089', reason: 'retracted', status: 'withdrawn', findings: [1] }],
          audit_trail: {},
        })),
      );

      const [w1, r1, w2, r2] = await Promise.all([
        runCli(['withdraw', 'arXiv:2402.15089', '--reason', 'retracted', '--from', corpus1], work),
        runCli(['requalify', '--resolve', dispatch1, 'arXiv:2402.15089', '--mode', 'regrounded', '--note', 'ok'], work),
        runCli(['withdraw', 'arXiv:2402.15089', '--reason', 'fabricated', '--from', corpus2], work),
        runCli(['requalify', '--resolve', dispatch2, 'arXiv:2402.15089', '--mode', 'regrounded', '--note', 'ok'], work),
      ]);

      assert.equal(w1.code, 1);
      assert.match(w1.stderr, /withdrawals is not an array/);
      assert.equal(r1.code, 1);
      assert.match(r1.stderr, /withdrawals is not an array/);

      assert.equal(w2.code, 1);
      assert.match(w2.stderr, /audit_trail is not an array/);
      assert.equal(r2.code, 1);
      assert.match(r2.stderr, /audit_trail is not an array/);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });

  it('fails closed on unclosed fence before Step 3 and missing/renamed Step 3 during requalify --resolve --mode removed (906214a4)', async () => {
    const work = mkdtempSync(join(tmpdir(), 'ss-fence-bypass-'));
    try {
      const corpus = join(work, 'corpus');
      mkdirSync(corpus, { recursive: true });
      const dFence = join(corpus, 'fence.dispatch.md');
      const dRenamed = join(corpus, 'renamed.dispatch.md');
      writeFileSync(dFence, DISPATCH);
      writeFileSync(dRenamed, DISPATCH);
      assert.equal(
        (await runCli(['withdraw', 'arXiv:2402.15089', '--reason', 'retracted', '--from', corpus], work)).code,
        0,
      );

      // 1) Pre-Step-3 unclosed fence hides Step 3 — lintText emits unclosed-fence AND --mode removed fails closed.
      const hiddenByFence = '# Demo\n\n```md\n## Step 3 — Research grounding\n1. **Finding.** Zhu et al. 2024 (arXiv:2402.15089).\n';
      const lintHidden = lintText('fence.dispatch.md', hiddenByFence, true);
      assert.equal(lintHidden.ok, false);
      assert.ok(lintHidden.problems.some((p) => p.rule === 'unclosed-fence'));

      writeFileSync(dFence, hiddenByFence);
      const resFence = await runCli(
        ['requalify', '--resolve', dFence, 'arXiv:2402.15089', '--mode', 'removed', '--note', 'bypass attempt'],
        work,
      );
      assert.equal(resFence.code, 1);
      assert.match(resFence.stderr, /unclosed code fence/);

      // 2) Altered Step 3 heading hides Step 3 — --mode removed fails closed instead of clearing withdrawal.
      writeFileSync(
        dRenamed,
        '# Demo\n\n## Step 3 — Altered Heading\n1. **Finding.** Zhu et al. 2024 (arXiv:2402.15089).\n',
      );
      const resRenamed = await runCli(
        ['requalify', '--resolve', dRenamed, 'arXiv:2402.15089', '--mode', 'removed', '--note', 'rename bypass'],
        work,
      );
      assert.equal(resRenamed.code, 1);
      assert.match(resRenamed.stderr, /missing or altered "Research grounding" heading/);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });

  it('guards null locks, unknown withdrawal status, version-decoupled results_sha256, and atomic withdraw (dc02ee1c)', async () => {
    const work = mkdtempSync(join(tmpdir(), 'ss-dc02ee1c-'));
    try {
      // 1) verifyLockObject returns problem on null/array lock instead of crashing
      const lockDir = join(work, 'locks');
      mkdirSync(lockDir, { recursive: true });
      const lockDispatch = join(lockDir, 'a.dispatch.md');
      const nullLock = join(lockDir, 'null.lock.json');
      const arrLock = join(lockDir, 'arr.lock.json');
      writeFileSync(lockDispatch, DISPATCH);
      writeFileSync(nullLock, 'null\n');
      writeFileSync(arrLock, '[]\n');
      assert.deepEqual(verifyLockObject(lockDispatch, nullLock, { steps: [] }), ['lock is not a JSON object']);
      assert.deepEqual(verifyLockObject(lockDispatch, arrLock, { steps: [] }), ['lock is not a JSON object']);
      // 2) Unknown withdrawal status fails closed in requalify --check
      const corpusStatus = join(work, 'status-corpus');
      mkdirSync(corpusStatus, { recursive: true });
      writeFileSync(join(corpusStatus, 'a.dispatch.md'), DISPATCH);
      writeFileSync(
        join(corpusStatus, 'a.withdrawn.json'),
        JSON.stringify(signSidecar({
          schema: WITHDRAWN_SCHEMA,
          dispatch: 'a.dispatch.md',
          version: 1,
          withdrawals: [{ identifier: 'arxiv:2402.15089', reason: 'retracted', status: 'pending', findings: [1] }],
          audit_trail: [],
        })),
      );
      const checkUnknown = await runCli(['requalify', '--check', corpusStatus, '--json'], work);
      assert.equal(checkUnknown.code, 1);
      const checkParsed = JSON.parse(checkUnknown.stdout);
      assert.equal(checkParsed.ok, false);
      assert.ok(checkParsed.problems.some((p) => /unrecognized status "pending"/.test(p)));

      // 3) return --check tolerates study_swarm_version bump without breaking results_sha256
      const retDir = join(work, 'ret');
      mkdirSync(retDir, { recursive: true });
      const dp = join(retDir, 'demo.dispatch.md');
      writeFileSync(dp, DISPATCH);
      assert.equal((await runCli(['return', dp], retDir)).code, 0);
      const resJsonPath = join(retDir, 'demo.results.json');
      const resObj = JSON.parse(readFileSync(resJsonPath, 'utf8'));
      resObj.study_swarm_version = '9.9.9-upgraded';
      writeFileSync(resJsonPath, JSON.stringify(resObj, null, 2) + '\n');
      const retCheck = await runCli(['return', '--check', dp], retDir);
      assert.equal(retCheck.code, 0, retCheck.stderr);

      // 4) withdraw validates all sidecars before writing any (no partial corpus mutation)
      const corpusAtomic = join(work, 'atomic-corpus');
      mkdirSync(corpusAtomic, { recursive: true });
      writeFileSync(join(corpusAtomic, 'a.dispatch.md'), DISPATCH);
      writeFileSync(join(corpusAtomic, 'b.dispatch.md'), DISPATCH);
      writeFileSync(
        join(corpusAtomic, 'b.withdrawn.json'),
        JSON.stringify({ schema: WITHDRAWN_SCHEMA, dispatch: 'b.dispatch.md', withdrawals: [], audit_trail: [], withdrawn_sha256: 'sha256-tampered' }),
      );
      const wFail = await runCli(['withdraw', 'arXiv:2402.15089', '--reason', 'retracted', '--from', corpusAtomic, '--json'], work);
      assert.equal(wFail.code, 1);
      assert.equal(existsSync(join(corpusAtomic, 'a.withdrawn.json')), false, 'clean sibling sidecar must not be written when another sidecar fails validation');
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });
});
