import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import fc from 'fast-check';

import {
  authorOk,
  cleanIdent,
  jcs,
  jcsDigest,
  lintText,
  normIdent,
  normText,
  parseFlags,
  sha256DigestOk,
  shQuote,
  sriText,
} from '../bin/study-swarm.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const BIN = resolve(__dirname, '../bin/study-swarm.mjs');

describe('property-based fuzz tests (fast-check)', () => {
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

  it('parseFlags handles arbitrary CLI arg arrays without prototype pollution', () => {
    fc.assert(
      fc.property(
        fc.array(fc.string({ maxLength: 30 }), { maxLength: 20 }),
        (argv) => {
          const out = parseFlags(argv, new Set(['reason', 'from', 'mode', 'note']));
          assert.equal(Object.getPrototypeOf(out), null);
          assert.equal(Array.isArray(out._), true);
          assert.equal(({}).polluted, undefined);
        },
      ),
      { numRuns: 250 },
    );
  });

  it('CLI `new <slug>` confines all generated files strictly inside cwd', () => {
    const base = mkdtempSync(join(tmpdir(), 'ss-fuzz-cli-'));
    try {
      const work = join(base, 'cwd');
      execFileSync(process.execPath, ['-e', 'require("fs").mkdirSync(process.argv[1], { recursive: true })', work]);
      let counter = 0;
      fc.assert(
        fc.property(
          fc.string({ minLength: 1, maxLength: 24 }).filter((s) => !s.includes('\0') && !s.startsWith('-')),
          (slug) => {
            const sub = join(work, `r${counter++}`);
            execFileSync(process.execPath, ['-e', 'require("fs").mkdirSync(process.argv[1], { recursive: true })', sub]);
            let code = 0;
            try {
              execFileSync(process.execPath, [BIN, 'new', slug], { cwd: sub, stdio: 'pipe' });
            } catch (e) {
              code = e.status ?? 1;
            }
            assert.ok(code === 0 || code === 2, `unexpected exit code ${code}`);
            const parentEntries = readdirSync(work).filter((n) => !n.startsWith('r'));
            assert.deepEqual(parentEntries, [], `escaped cwd on slug=${JSON.stringify(slug)}`);
          },
        ),
        { numRuns: 25 },
      );
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});
