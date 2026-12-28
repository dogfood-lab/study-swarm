import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, existsSync, writeFileSync, readFileSync, readdirSync } from 'node:fs';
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
  lockDigestBody,
  lockPathFor,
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
  withdrawnPathFor,
} from '../bin/study-swarm.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');
const BIN = resolve(ROOT, 'bin/study-swarm.mjs');

function runCli(args, cwd = ROOT, input = undefined) {
  try {
    const stdout = execFileSync(process.execPath, [BIN, ...args], {
      cwd,
      encoding: 'utf8',
      stdio: 'pipe',
      ...(input !== undefined ? { input } : {}),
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

describe('strict CLI flag parsing and --help interception', () => {
  it('intercepts --help and -h on every subcommand with exit 0 and no filesystem writes', () => {
    const work = mkdtempSync(join(tmpdir(), 'ss-help-'));
    try {
      const subcommands = ['protocol', 'new', 'lint', 'return', 'lock', 'withdraw', 'requalify'];
      for (const cmd of subcommands) {
        for (const flag of ['--help', '-h']) {
          const res = runCli([cmd, flag], work);
          assert.equal(res.code, 0, `${cmd} ${flag} failed: ${res.stderr}`);
          assert.match(res.stdout, /USAGE/);
          assert.deepEqual(readdirSync(work), [], `${cmd} ${flag} mutated cwd`);
        }
      }
      assert.equal(existsSync(join(work, '--help.dispatch.md')), false);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });

  it('rejects unknown flags, trailing value flags, extra positionals, and conflicting modes with exit 2 and no cwd writes', () => {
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

      for (const argv of cases) {
        const res = runCli(argv, work);
        assert.equal(res.code, 2, `expected exit 2 for [${argv.join(' ')}], got ${res.code} (stdout=${res.stdout}, stderr=${res.stderr})`);
        assert.ok(res.stderr.trim().length > 0, `expected actionable stderr for [${argv.join(' ')}]`);
        assert.deepEqual(readdirSync(work).sort(), before, `cwd mutated on rejected command [${argv.join(' ')}]`);
      }
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });

  it('preserves "-" as the stdin path token in lint', () => {
    const clean = '# Stdin\n\n## Research grounding\n1. **Finding.** Huang et al. 2023 (arXiv:2310.01798). Implication.\n';
    const res = runCli(['lint', '--json', '-'], ROOT, clean);
    assert.equal(res.code, 0, res.stderr);
    const parsed = JSON.parse(res.stdout);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.file, '<stdin>');
    assert.equal(parsed.findingCount, 1);
  });
});

describe('version-decoupled locks and explicit drift reporting', () => {
  it('excludes study_swarm_version from lock_sha256 and verifies cross-version locks cleanly', () => {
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

      const createRes = runCli(['lock', dispatch, '--from', orchPath], work);
      assert.equal(createRes.code, 0, createRes.stderr);

      const lock = JSON.parse(readFileSync(lockPath, 'utf8'));
      assert.equal(lock.lock_sha256, jcsDigest(lockDigestBody(lock)));

      // Simulate a lock created under an earlier patch version (2.1.0 -> verified under 2.1.1)
      const crossVer = { ...lock, study_swarm_version: '2.1.0' };
      writeFileSync(lockPath, JSON.stringify(crossVer, null, 2) + '\n');
      const verifyCross = runCli(['lock', '--verify', dispatch, '--from', orchPath], work);
      assert.equal(verifyCross.code, 0, verifyCross.stderr);
      const verifySelf = runCli(['lock', '--verify', dispatch], work);
      assert.equal(verifySelf.code, 0, verifySelf.stderr);

      // Simulate a legacy pre-fix lock where study_swarm_version: "2.1.0" WAS hashed into lock_sha256
      const { lock_sha256: _omit, ...legacyBody } = { ...lock, study_swarm_version: '2.1.0' };
      const legacyLock = { ...legacyBody, lock_sha256: jcsDigest(legacyBody) };
      assert.notEqual(legacyLock.lock_sha256, lock.lock_sha256);
      writeFileSync(lockPath, JSON.stringify(legacyLock, null, 2) + '\n');
      const verifyLegacy = runCli(['lock', '--verify', dispatch, '--from', orchPath], work);
      assert.equal(verifyLegacy.code, 0, verifyLegacy.stderr);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });

  it('surfaces verification, params, schema_dialect, and unexpected field mismatches explicitly', () => {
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
      assert.equal(runCli(['lock', dispatch, '--from', orchPath], work).code, 0);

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
  it('ignores # comments inside backtick, tilde, and nested fences in Research grounding, firstHeading, and Step 5', () => {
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
      const lintRes = runCli(['lint', '--json', '--strict', dp], work);
      assert.equal(lintRes.code, 0, lintRes.stderr || lintRes.stdout);
      const lintJson = JSON.parse(lintRes.stdout);
      assert.equal(lintJson.ok, true);
      assert.equal(lintJson.findingCount, 4);

      const retRes = runCli(['return', dp], work);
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
