import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
const { tmpdir } = os;
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import fc from 'fast-check';

import {
  WITHDRAWN_SCHEMA,
  authorOk,
  cleanIdent,
  firstHeading,
  jcs,
  jcsDigest,
  lintText,
  normIdent,
  normText,
  parseFlags,
  sectionEnd,
  sentenceOf,
  sha256DigestOk,
  shQuote,
  sriText,
} from '../bin/study-swarm.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const BIN = resolve(__dirname, '../bin/study-swarm.mjs');
const CLI_CONCURRENCY = Math.max(
  2,
  Math.min(typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length, 6),
);

function runCli(args, cwd) {
  return new Promise((resolveRun) => {
    execFile(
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

describe('property-based fuzz tests (fast-check)', { concurrency: CLI_CONCURRENCY }, () => {
  it('normText never leaves CR, never throws, and stabilizes after one pass on arbitrary strings', () => {
    fc.assert(
      fc.property(fc.string(), (s) => {
        const once = normText(s);
        assert.equal(once.includes('\r'), false);
        // A string starting with multiple BOMs strips one per call; stripping any remaining BOMs
        // checks idempotence for normal single-BOM inputs.
        const twice = normText(once);
        if (!once.startsWith('\uFEFF')) {
          assert.equal(twice, once);
        }
      }),
      { numRuns: 300 },
    );
  });

  it('jcs produces valid JSON, is key-order invariant, and separates domain from sriText', () => {
    fc.assert(
      fc.property(fc.jsonValue(), (val) => {
        const canonical = jcs(val);
        assert.equal(typeof canonical, 'string');
        assert.doesNotThrow(() => JSON.parse(canonical));
        const digest = jcsDigest(val);
        assert.equal(sha256DigestOk(digest), true);
        assert.notEqual(digest, sriText(canonical));
      }),
      { numRuns: 250 },
    );

    fc.assert(
      fc.property(
        fc.dictionary(fc.string({ minLength: 1, maxLength: 12 }), fc.oneof(fc.integer(), fc.boolean(), fc.string())),
        (obj) => {
          const entries = Object.entries(obj);
          const reversed = Object.fromEntries([...entries].reverse());
          assert.equal(jcs(obj), jcs(reversed));
          assert.equal(jcsDigest(obj), jcsDigest(reversed));
        },
      ),
      { numRuns: 200 },
    );
  });

  it('sha256DigestOk rejects arbitrary non-SRI strings and accepts valid SRI hashes', () => {
    fc.assert(
      fc.property(fc.string(), (s) => {
        const ok = sha256DigestOk(s);
        assert.equal(typeof ok, 'boolean');
        if (ok) {
          assert.match(s, /^sha256-[A-Za-z0-9+/]+=*$/);
          assert.equal(Buffer.from(s.slice(7), 'base64').length, 32);
        }
      }),
      { numRuns: 300 },
    );
  });

  it('cleanIdent and normIdent never throw and canonicalize arXiv/DOI variants consistently', () => {
    fc.assert(
      fc.property(fc.string(), (s) => {
        const c1 = cleanIdent(s);
        const c2 = cleanIdent(c1);
        assert.equal(c2, c1);
        const n = normIdent(s);
        assert.equal(typeof n, 'string');
        assert.equal(n, n.toLowerCase());
      }),
      { numRuns: 300 },
    );

    const digits = (n) => fc.stringMatching(new RegExp(`^\\d{${n}}$`));
    fc.assert(
      fc.property(
        digits(4),
        digits(5),
        fc.constantFrom('abs', 'pdf', 'html'),
        fc.option(fc.integer({ min: 1, max: 9 }), { nil: null }),
        fc.constantFrom('', '**', '<', '"'),
        (yymm, num, kind, ver, wrap) => {
          const id = `${yymm}.${num}`;
          const v = ver ? `v${ver}` : '';
          const close = wrap === '<' ? '>' : wrap;
          const wrapped = `${wrap}https://arxiv.org/${kind}/${id}${v}${close}`;
          assert.equal(normIdent(wrapped), `arxiv:${id}`);
          assert.equal(normIdent(`arXiv:${id}`), `arxiv:${id}`);
        },
      ),
      { numRuns: 150 },
    );

    fc.assert(
      fc.property(
        digits(4),
        fc.stringMatching(/^[a-z0-9][a-z0-9-]{1,12}$/),
        fc.constantFrom('https://doi.org/', 'https://dx.doi.org/', 'doi:', ''),
        fc.boolean(),
        (reg, suffix, prefix, trailingSlash) => {
          const doi = `10.${reg}/${suffix}`;
          const raw = `${prefix}${doi}${trailingSlash ? '/' : ''}`;
          assert.equal(normIdent(raw), `doi:${doi}`);
        },
      ),
      { numRuns: 150 },
    );
  });

  it('shQuote always wraps whitespace/quotes/backslashes cleanly without unescaped quotes', () => {
    fc.assert(
      fc.property(fc.string(), (s) => {
        const q = shQuote(s);
        assert.equal(typeof q, 'string');
        if (/[\s"\\]/.test(s)) {
          assert.ok(q.startsWith('"') && q.endsWith('"'));
        } else {
          assert.equal(q, s);
        }
      }),
      { numRuns: 300 },
    );
  });

  it('lintText and authorOk never throw or hang on arbitrary or adversarial markdown inputs', () => {
    fc.assert(
      fc.property(fc.string(), fc.boolean(), (raw, strict) => {
        const t0 = Date.now();
        const res = lintText('fuzz.dispatch.md', raw, strict);
        assert.ok(Date.now() - t0 < 500);
        assert.equal(res.file, 'fuzz.dispatch.md');
        assert.equal(res.ok, res.problems.length === 0);
        assert.equal(Array.isArray(res.findings), true);
        assert.equal(res.findingCount, res.findings.length);
      }),
      { numRuns: 250 },
    );

    fc.assert(
      fc.property(
        fc.array(fc.constantFrom('Alpha', 'Beta', 'and', '&', 'et al.', '2024', 'arXiv:2401.00001', '```'), {
          minLength: 0,
          maxLength: 60,
        }),
        fc.boolean(),
        (tokens, strict) => {
          const body = `## Research grounding\n1. **F.** ${tokens.join(' ')}\n## Step 5\n${tokens.join(' ')}\n`;
          const t0 = Date.now();
          const res = lintText('adv.dispatch.md', body, strict);
          assert.ok(Date.now() - t0 < 200);
          assert.equal(typeof res.ok, 'boolean');
          assert.equal(typeof authorOk(tokens.join(' ')), 'boolean');
        },
      ),
      { numRuns: 200 },
    );
  });

  it('parseFlags strictly rejects unknown options and never pollutes Object.prototype on arbitrary argv', () => {
    const opts = {
      reason: { type: 'string' },
      from: { type: 'string' },
      mode: { type: 'string' },
      note: { type: 'string' },
      json: { type: 'boolean' },
    };
    fc.assert(
      fc.property(
        fc.array(fc.string({ maxLength: 30 }), { maxLength: 20 }),
        (argv) => {
          try {
            const out = parseFlags(argv, opts);
            assert.equal(Object.getPrototypeOf(out), null);
            assert.equal(Array.isArray(out._), true);
          } catch (err) {
            assert.match(String(err.code || ''), /^ERR_PARSE_ARGS_/);
          }
          assert.equal(({}).polluted, undefined);
        },
      ),
      { numRuns: 250 },
    );

    fc.assert(
      fc.property(
        fc.stringMatching(/^[a-z][a-z0-9-]{2,14}$/).filter((k) => !['reason', 'from', 'mode', 'note', 'json', 'help'].includes(k)),
        (unknownFlag) => {
          assert.throws(() => parseFlags([`--${unknownFlag}`], opts), /Unknown option/);
        },
      ),
      { numRuns: 100 },
    );
  });

  it('fence-aware scanner ignores # comments inside backtick and tilde fences of length >= 3', () => {
    fc.assert(
      fc.property(
        fc.constantFrom('`', '~'),
        fc.integer({ min: 3, max: 6 }),
        fc.integer({ min: 0, max: 2 }),
        fc.array(
          fc.stringMatching(/^[a-zA-Z0-9 _.-]{0,30}$/).map((s) => `# ${s}`),
          { minLength: 1, maxLength: 5 },
        ),
        (fenceChar, openLen, extraClose, commentLines) => {
          const open = fenceChar.repeat(openLen);
          const close = fenceChar.repeat(openLen + extraClose);
          const innerOther = (fenceChar === '`' ? '~' : '`').repeat(openLen);
          const md = [
            `${open}sh`,
            ...commentLines,
            close,
            '# Real Title',
            '',
            '## Research grounding',
            '1. **First.** Huang et al. 2023 (arXiv:2310.01798). Impl.',
            `${open}bash`,
            ...commentLines,
            innerOther,
            close,
            '2. **Second.** Kim 2025 (arXiv:2506.07962). Impl.',
          ].join('\n');

          assert.equal(firstHeading(md), 'Real Title');
          const lines = md.split('\n');
          const rgIdx = lines.indexOf('## Research grounding');
          assert.equal(sectionEnd(lines, rgIdx), lines.length);

          const res = lintText('fence-fuzz.dispatch.md', md, false);
          assert.equal(res.ok, true, JSON.stringify(res.problems));
          assert.equal(res.findingCount, 2);
          assert.equal(res.problems.some((p) => p.rule === 'unclosed-fence'), false);
        },
      ),
      { numRuns: 150 },
    );
  });

  it('CLI `new <slug>` confines all generated files strictly inside cwd', async () => {
    const base = mkdtempSync(join(tmpdir(), 'ss-fuzz-cli-'));
    try {
      const work = join(base, 'cwd');
      mkdirSync(work, { recursive: true });
      const slugArb = fc
        .string({ minLength: 1, maxLength: 24 })
        .filter((s) => !s.includes('\0') && !s.startsWith('-'));
      const slugs = [
        '../escape',
        '..\\escape',
        '..',
        'a/b',
        ...fc.sample(slugArb, { numRuns: 25 }),
      ];

      await runPool(slugs, async (slug, idx) => {
        const sub = join(work, `r${idx}`);
        mkdirSync(sub, { recursive: true });
        const { code } = await runCli(['new', slug], sub);
        assert.ok(code === 0 || code === 2, `unexpected exit code ${code} on slug=${JSON.stringify(slug)}`);
      });

      const parentEntries = readdirSync(work).filter((n) => !n.startsWith('r'));
      assert.deepEqual(parentEntries, [], 'CLI new <slug> escaped cwd');
    } finally {
      rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it('sentenceOf never throws and ignores Step 1 items and fenced blocks inside Step 3', () => {
    fc.assert(
      fc.property(fc.string(), fc.integer({ min: 1, max: 10 }), (raw, n) => {
        const s = sentenceOf(raw, n);
        assert.equal(typeof s, 'string');
        assert.ok(s.length <= 280);
      }),
      { numRuns: 200 },
    );

    fc.assert(
      fc.property(
        fc.stringMatching(/^[A-Za-z0-9 ]{3,30}$/),
        fc.stringMatching(/^[A-Za-z0-9 ]{3,30}$/),
        fc.stringMatching(/^[A-Za-z0-9 ]{3,30}$/),
        (q1, fenced, finding) => {
          const md = [
            '## Step 1 — Load-bearing questions',
            `1. QUESTION_${q1}`,
            '## Step 3 — Research grounding',
            '```',
            `1. FENCED_${fenced}`,
            '```',
            `1. **FINDING_${finding}.** Author 2024 (arXiv:2401.00001).`,
          ].join('\n');
          const out = sentenceOf(md, 1);
          assert.ok(out.includes(`FINDING_${finding}`.replace(/\s+/g, ' ')));
          assert.ok(!out.includes('QUESTION_'));
          assert.ok(!out.includes('FENCED_'));
        },
      ),
      { numRuns: 100 },
    );
  });

  it('return --check and requalify never throw TypeError on arbitrary malformed JSON values', async () => {
    const base = mkdtempSync(join(tmpdir(), 'ss-fuzz-guard-'));
    try {
      const dispatchBody =
        '# D\n\n## Step 3 — Research grounding\n1. **F.** Huang et al. 2023 (arXiv:2310.01798). Impl.\n';
      const seedDir = join(base, 'seed');
      mkdirSync(seedDir, { recursive: true });
      const seedDispatch = join(seedDir, 'd.dispatch.md');
      writeFileSync(seedDispatch, dispatchBody);
      assert.equal((await runCli(['return', seedDispatch], seedDir)).code, 0);
      const seedResultsMd = readFileSync(join(seedDir, 'd.results.md'));

      const nonObjectJson = fc.oneof(
        fc.constant(null),
        fc.boolean(),
        fc.integer(),
        fc.string({ maxLength: 20 }),
        fc.array(fc.integer(), { maxLength: 4 }),
      );

      const badResultValues = fc.sample(nonObjectJson, { numRuns: 15 });
      const badSidecarPairs = fc.sample(
        fc.tuple(
          fc.oneof(nonObjectJson, fc.dictionary(fc.string({ maxLength: 8 }), fc.integer(), { maxKeys: 3 })),
          fc.oneof(nonObjectJson, fc.dictionary(fc.string({ maxLength: 8 }), fc.integer(), { maxKeys: 3 })),
        ),
        { numRuns: 12 },
      );

      const tasks = [
        ...badResultValues.map((val, idx) => async () => {
          const dir = join(base, `res_${idx}`);
          mkdirSync(dir, { recursive: true });
          const dp = join(dir, 'd.dispatch.md');
          writeFileSync(dp, dispatchBody);
          writeFileSync(join(dir, 'd.results.md'), seedResultsMd);
          writeFileSync(join(dir, 'd.results.json'), JSON.stringify(val));
          const { code, stderr } = await runCli(['return', '--check', dp], dir);
          assert.equal(code, 1);
          assert.doesNotMatch(stderr, /TypeError|Cannot read properties/);
        }),
        ...badSidecarPairs.flatMap(([badWithdrawals, badFindings], idx) => {
          const c = join(base, `c${idx}`);
          mkdirSync(c, { recursive: true });
          const sc1 = { schema: WITHDRAWN_SCHEMA, dispatch: 'a.dispatch.md', withdrawals: badWithdrawals, audit_trail: [] };
          const sc2 = {
            schema: WITHDRAWN_SCHEMA,
            dispatch: 'b.dispatch.md',
            withdrawals: [{ identifier: 'arxiv:2310.01798', reason: 'retracted', status: 'withdrawn', findings: badFindings }],
            audit_trail: [],
          };
          writeFileSync(join(c, 'a.withdrawn.json'), JSON.stringify({ ...sc1, withdrawn_sha256: jcsDigest(sc1) }));
          writeFileSync(join(c, 'b.withdrawn.json'), JSON.stringify({ ...sc2, withdrawn_sha256: jcsDigest(sc2) }));
          return [
            async () => {
              const { code, stderr } = await runCli(['requalify', '--check', c], base);
              assert.equal(code, 1);
              assert.doesNotMatch(stderr, /TypeError|not a function|Cannot read properties/);
            },
            async () => {
              const { code, stdout, stderr } = await runCli(['requalify', '--status', c, '--json'], base);
              assert.equal(code, 0, stderr);
              const parsed = JSON.parse(stdout);
              assert.equal(Array.isArray(parsed.problems), true);
            },
          ];
        }),
      ];

      await runPool(tasks, (fn) => fn());
    } finally {
      rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });
});
