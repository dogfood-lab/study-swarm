// Smoke test for the study-swarm CLI. Exits 0 on pass, 1 on fail.
// Dev-only — not shipped in the npm tarball (excluded by the package.json `files` allowlist).
// Temp files are created under a throwaway os.tmpdir() directory and removed in `finally`,
// so a failed/interrupted run never leaks scratch files into the working tree.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, existsSync, writeFileSync, mkdirSync, readFileSync, symlinkSync } from 'node:fs';
import os from 'node:os';
const { tmpdir } = os;
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const BIN = resolve(__dirname, '../bin/study-swarm.mjs');

// Run the CLI asynchronously. Returns Promise<{ code, stdout, stderr }>; never rejects on non-zero exit.
const run = (args, opts = {}) => new Promise((resolveRun) => {
  const { input, ...execOpts } = opts;
  const child = execFile(
    process.execPath,
    [BIN, ...args],
    { encoding: 'utf8', ...execOpts },
    (err, stdout, stderr) => {
      if (!err) {
        resolveRun({ code: 0, stdout: stdout ?? '', stderr: stderr ?? '' });
        return;
      }
      const code = typeof err.code === 'number' ? err.code : 1;
      resolveRun({
        code,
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

let ok = true;
const checks = [];
const check = (name, fn) => {
  checks.push({ name, fn });
};
const maxConcurrency = Math.max(
  1,
  Math.min(typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length, 8),
);
const runChecks = async () => {
  const results = new Array(checks.length);
  let nextIndex = 0;
  const worker = async () => {
    while (nextIndex < checks.length) {
      const idx = nextIndex++;
      const { name, fn } = checks[idx];
      try {
        await fn();
        results[idx] = { ok: true, name };
      } catch (e) {
        results[idx] = { ok: false, name, error: e };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(maxConcurrency, checks.length) }, () => worker()));
  for (const r of results) {
    if (r.ok) console.log(`ok  ${r.name}`);
    else { ok = false; console.error(`ERR ${r.name}: ${r.error.message}`); }
  }
};
const eq = (got, want, label) => { if (got !== want) throw new Error(`${label}: expected ${want}, got ${got}`); };

const work = mkdtempSync(join(tmpdir(), 'study-swarm-smoke-'));

try {
  // --- basic commands ---
  check('version prints semver', async () => {
    const v = (await run(['version'])).stdout.trim();
    if (!/^\d+\.\d+\.\d+/.test(v)) throw new Error(`got "${v}"`);
  });
  check('help prints usage', async () => {
    if (!/USAGE/.test((await run(['help'])).stdout)) throw new Error('no USAGE block');
  });
  check('protocol prints the steps', async () => {
    if (!/Step 1/.test((await run(['protocol'])).stdout)) throw new Error('no "Step 1" in output');
  });

  // --- exit-code 2 contract (usage / runtime errors) ---
  check('unknown command exits 2', async () => eq((await run(['bogus'])).code, 2, 'exit'));
  check('new with no slug exits 2', async () => eq((await run(['new'])).code, 2, 'exit'));
  check('lint with no file exits 2', async () => eq((await run(['lint'])).code, 2, 'exit'));
  check('lint on a missing file exits 2', async () => eq((await run(['lint', join(work, 'nope.md')])).code, 2, 'exit'));

  // --- `new` scaffolding + safety ---
  check('new scaffolds a dispatch', async () => {
    const r = await run(['new', 'demo'], { cwd: work });
    eq(r.code, 0, 'exit');
    if (!existsSync(join(work, 'demo.dispatch.md'))) throw new Error('dispatch not created');
  });
  check('new refuses to overwrite (exit 2)', async () => {
    const d = join(work, 'overwrite'); mkdirSync(d, { recursive: true });
    eq((await run(['new', 'demo'], { cwd: d })).code, 0, 'initial create');
    const r = await run(['new', 'demo'], { cwd: d });
    eq(r.code, 2, 'exit');
    if (!/refusing to overwrite/.test(r.stderr)) throw new Error('wrong message');
  });
  check('new never escapes the working directory (path traversal)', async () => {
    const sub = join(work, 'sub');
    mkdirSync(sub, { recursive: true });
    const r = await run(['new', '../escape'], { cwd: sub });
    // Either it rejects, or it confines the file to cwd — but it must NOT create ../escape.dispatch.md.
    if (existsSync(join(work, 'escape.dispatch.md'))) throw new Error('escaped to parent directory!');
  });
  check('new rejects a pure-dots slug (exit 2)', async () => eq((await run(['new', '..'], { cwd: work })).code, 2, 'exit'));
  check('new sanitizes a path-separator slug to a hyphen and confines the file to cwd', async () => {
    const d = join(work, 'sanitize'); mkdirSync(d, { recursive: true });
    const r = await run(['new', 'a/b'], { cwd: d });
    eq(r.code, 0, 'exit');
    if (!existsSync(join(d, 'a-b.dispatch.md'))) throw new Error('expected a-b.dispatch.md in cwd');
    if (existsSync(join(d, 'a', 'b.dispatch.md'))) throw new Error('created a nested path instead of confining to cwd');
    if (!/slug sanitized to "a-b"/.test(r.stdout)) throw new Error('missing the "slug sanitized to" note');
  });

  // --- lint: the sourcing gate ---
  const lintFile = (name, body) => { const p = join(work, name); writeFileSync(p, body); return p; };

  check('lint flags the unfilled template (exit 1)', async () => {
    await run(['new', 'tmpl'], { cwd: work });
    eq((await run(['lint', join(work, 'tmpl.dispatch.md')])).code, 1, 'exit');
  });
  check('lint passes a well-sourced dispatch (exit 0)', async () => {
    const p = lintFile('ok.dispatch.md', '# d\n\n## Research grounding\n1. **A real finding.** Huang et al. 2023 (arXiv:2310.01798). Implication for the design.\n');
    eq((await run(['lint', p])).code, 0, 'exit');
  });
  check('lint rejects a "studies show" gesture (exit 1)', async () => {
    const p = lintFile('gesture.dispatch.md', '# d\n\n## Research grounding\n1. **Studies show verifiers help.** Kambhampati 2024 (arXiv:2402.01817). Implication.\n');
    const r = await run(['lint', p]);
    eq(r.code, 1, 'exit');
    if (!/don't gesture/.test(r.stderr)) throw new Error('banned-phrase message missing');
  });
  check('lint flags a missing "Research grounding" section (exit 1)', async () => {
    const p = lintFile('nosection.dispatch.md', '# d\n\n## Some other heading\n1. **A finding.** Huang 2023 (arXiv:2310.01798).\n');
    const r = await run(['lint', p]);
    eq(r.code, 1, 'exit');
    if (!/Research grounding/.test(r.stderr)) throw new Error('missing-section message missing');
  });
  check('lint does not accept an arXiv id YYMM prefix as a year (exit 1)', async () => {
    // No spelled-out year; arXiv:2011.* must NOT satisfy the year requirement.
    const p = lintFile('noyear.dispatch.md', '# d\n\n## Research grounding\n1. **A finding.** Someone (arXiv:2011.01234). Implication.\n');
    const r = await run(['lint', p]);
    eq(r.code, 1, 'exit');
    if (!/missing a year/.test(r.stderr)) throw new Error('expected "missing a year"');
  });
  check('lint is not shadowed by a title that mentions "research grounding" (exit 0)', async () => {
    const p = lintFile('shadow.dispatch.md', '# Retry policy: a research grounding exercise\n\n## Research grounding\n1. **A real finding.** Huang et al. 2023 (arXiv:2310.01798). Implication.\n');
    eq((await run(['lint', p])).code, 0, 'exit');
  });
  check('lint flags a finding with no author (exit 1)', async () => {
    const p = lintFile('noauthor.dispatch.md', '# d\n\n## Research grounding\n1. **A real finding.** 2024 (arXiv:2310.01798). Implication.\n');
    const r = await run(['lint', p]);
    eq(r.code, 1, 'exit');
    if (!/missing an author/.test(r.stderr)) throw new Error('expected "missing an author"');
  });
  check('lint accepts a non-ASCII author name (exit 0)', async () => {
    const p = lintFile('unicode.dispatch.md', '# d\n\n## Research grounding\n1. **Contrastive explanations help.** Buçinca et al. 2024 (arXiv:2410.04253). Implication.\n');
    eq((await run(['lint', p])).code, 0, 'exit');
  });
  check('lint ignores numbered lines inside a code fence (exit 0)', async () => {
    const p = lintFile('fence.dispatch.md', '# d\n\n## Research grounding\n1. **A real finding.** Huang et al. 2023 (arXiv:2310.01798). Implication.\n\n```\n1. example output\n2. more output\n```\n');
    eq((await run(['lint', p])).code, 0, 'exit');
  });
  check('lint fails an unclosed fence instead of ignoring the tail (exit 1)', async () => {
    const p = lintFile('openfence.dispatch.md', '# d\n\n## Research grounding\n1. **F.** Huang et al. 2023 (arXiv:2310.01798). Impl.\n```\nstudies show this with no author\n');
    const r = await run(['lint', '--json', p]);
    eq(r.code, 1, 'exit');
    if (!JSON.parse(r.stdout).problems.some((x) => x.rule === 'unclosed-fence')) throw new Error('expected unclosed-fence');
  });
  check('lint rejects a bare function word as an author (missing-author, exit 1)', async () => {
    const p = lintFile('the2024.dispatch.md', '# d\n\n## Research grounding\n1. **F.** The 2024 (arXiv:2310.01798). Impl.\n');
    const r = await run(['lint', '--json', p]);
    eq(r.code, 1, 'exit');
    if (!JSON.parse(r.stdout).problems.some((x) => x.rule === 'missing-author')) throw new Error('expected missing-author');
  });
  check('lint rejects a function-word year in any case, and still accepts a later real author', async () => {
    const bad = lintFile('thecaps.dispatch.md', '# d\n\n## Research grounding\n1. **F.** THE 2024 (arXiv:2310.01798). Impl.\n');
    eq((await run(['lint', bad])).code, 1, 'THE');
    const ok = lintFile('titleyear.dispatch.md', '# d\n\n## Research grounding\n1. **The 2024 benchmark.** Huang et al. 2023 (arXiv:2310.01798). Impl.\n');
    eq((await run(['lint', ok])).code, 0, 'later author');
  });
  check('withdraw sees a markdown-wrapped DOI (exit 0)', async () => {
    const d = join(work, 'wrapdoi'); mkdirSync(d);
    writeFileSync(join(d, 'a.dispatch.md'), '# d\n\n## Research grounding\n1. **F.** Huang et al. 2023 (<https://doi.org/10.1000/xyz182>). Impl.\n');
    eq((await run(['withdraw', '10.1000/xyz182', '--reason', 'retracted', '--from', d])).code, 0, 'withdraw');
  });
  check('lint keeps findings under a subheading inside Research grounding', async () => {
    const p = lintFile('subhead.dispatch.md', '# d\n\n## Research grounding\n1. **F.** Huang et al. 2023 (arXiv:2310.01798). Impl.\n\n### More\n2. **G.** Kim 2025 (arXiv:2506.07962). Impl.\nstudies show this.\n');
    const r = await run(['lint', '--json', p]);
    eq(r.code, 1, 'exit');
    const obj = JSON.parse(r.stdout);
    if (obj.findingCount !== 2) throw new Error('subheading hid a finding');
    if (!obj.problems.some((x) => x.rule === 'banned-gesture')) throw new Error('gesture under the subheading was not checked');
  });
  check('lint --strict does not treat a later "Notes on step 5" heading as the connection', async () => {
    const body = '# d\n\n## Research grounding\n1. **F.** Huang et al. 2023 (arXiv:2310.01798). Impl.\n\n## Step 5 — Architecture\n- **C1.** no citation here.\n\n## Notes on step 5\nHuang 2023 is mentioned.\n';
    eq((await run(['lint', '--strict', lintFile('notestep.dispatch.md', body)])).code, 1, 'exit');
  });
  check('withdraw matches an arxiv.org/html URL to the bare id', async () => {
    const d = join(work, 'arxivhtml'); mkdirSync(d);
    writeFileSync(join(d, 'a.dispatch.md'), '# d\n\n## Research grounding\n1. **F.** Huang et al. 2023 (https://arxiv.org/html/2402.15089). Impl.\n');
    eq((await run(['withdraw', 'arXiv:2402.15089', '--reason', 'retracted', '--from', d])).code, 0, 'withdraw');
  });
  check('withdraw matches a DOI URL that has a trailing slash', async () => {
    const d = join(work, 'doislash'); mkdirSync(d);
    writeFileSync(join(d, 'a.dispatch.md'), '# d\n\n## Research grounding\n1. **F.** Huang et al. 2023 (https://doi.org/10.1000/xyz182/). Impl.\n');
    eq((await run(['withdraw', '10.1000/xyz182', '--reason', 'retracted', '--from', d])).code, 0, 'withdraw');
  });
  check('requalify --check names a null withdrawal instead of crashing', async () => {
    const d = join(work, 'nullw'); mkdirSync(d);
    writeFileSync(join(d, 'a.withdrawn.json'), JSON.stringify({ schema: 'dispatch.withdrawn/v2', withdrawals: [null] }));
    const r = await run(['requalify', '--check', d]);
    eq(r.code, 1, 'exit');
    if (/Cannot read properties/.test(r.stderr)) throw new Error(r.stderr);
    if (!/not an object/.test(r.stderr)) throw new Error(r.stderr);
  });
  check('withdraw refuses an unclosed fence instead of reporting the citation absent (exit 1)', async () => {
    const d = join(work, 'fencewd'); mkdirSync(d);
    writeFileSync(join(d, 'a.dispatch.md'), '# d\n\n## Research grounding\n1. **F.** Huang et al. 2023 (arXiv:2310.01798). Impl.\n```\nalso arXiv:2402.15089\n');
    const r = await run(['withdraw', 'arXiv:2402.15089', '--reason', 'retracted', '--from', d]);
    eq(r.code, 1, 'exit');
    if (!/unclosed code fence/.test(r.stderr)) throw new Error(r.stderr);
  });
  check('lint accepts a comma between the author and the year (exit 0)', async () => {
    const p = lintFile('comma.dispatch.md', '# d\n\n## Research grounding\n1. **F.** Smith, 2024 (arXiv:2310.01798). Impl.\n2. **G.** Huang et al., 2023 (arXiv:2402.01817). Impl.\n');
    eq((await run(['lint', p])).code, 0, 'exit');
  });
  check('return writes a sheet and a kept record, and --check fails after the dispatch changes', async () => {
    const p = lintFile('ret.dispatch.md', '# Return me\n\n## Research grounding\n1. **F.** Huang et al. 2023 (arXiv:2310.01798). The foil helps.\n');
    eq((await run(['return', p])).code, 0, 'write');
    const jsonPath = p.replace(/\.dispatch\.md$/, '.results.json');
    const mdPath = p.replace(/\.dispatch\.md$/, '.results.md');
    if (!existsSync(jsonPath) || !existsSync(mdPath)) throw new Error('missing results files');
    const rec = JSON.parse(readFileSync(jsonPath, 'utf8'));
    if (rec.schema !== 'study-swarm.results/v1' || rec.findings.length !== 1) throw new Error('bad record');
    if (!/2310\.01798/.test(rec.findings[0].identifier || '')) throw new Error(rec.findings[0].identifier);
    if (!readFileSync(mdPath, 'utf8').includes(rec.results_sha256)) throw new Error('sheet missing the kept hash');
    eq((await run(['return', '--check', p])).code, 0, 'check');
    writeFileSync(p, readFileSync(p, 'utf8') + '\n');
    eq((await run(['return', '--check', p])).code, 1, 'drift');
  });
  check('lint uses the markdown finding number, not the list index', async () => {
    const body = '# d\n\n## Research grounding\n2. **A.** Huang et al. 2023 (arXiv:2310.01798). Impl.\n4. **B.** Kim 2025 (arXiv:2506.07962). Impl.\n\n## Step 5 — Architecture\n- **C1.** (findings 2, 4)\n';
    const r = await run(['lint', '--json', '--strict', lintFile('nums.dispatch.md', body)]);
    eq(r.code, 0, 'exit');
    const nums = JSON.parse(r.stdout).findings.map((f) => f.finding).join(',');
    if (nums !== '2,4') throw new Error(`numbers: ${nums}`);
  });
  check('withdraw matches an identifier that is not the first one on the finding', async () => {
    const d = join(work, 'twoid'); mkdirSync(d);
    writeFileSync(join(d, 'a.dispatch.md'), '# d\n\n## Research grounding\n1. **F.** Huang et al. 2023 (https://example.com/paper) also arXiv:2402.15089. Impl.\n');
    eq((await run(['withdraw', 'arXiv:2402.15089', '--reason', 'retracted', '--from', d])).code, 0, 'withdraw');
  });
  check('lint of a directory does not report clean when a dispatch is only a symlink (exit 1)', async () => {
    const d = join(work, 'links'); mkdirSync(d);
    const sub = join(d, 'sub'); mkdirSync(sub);
    const real = join(d, 'real.dispatch.md');
    writeFileSync(real, '# d\n\n## Research grounding\n1. **F.** 2024 (arXiv:2310.01798).\n');
    try { symlinkSync(real, join(sub, 'via.dispatch.md')); }
    catch (e) {
      if (e && (e.code === 'EPERM' || e.code === 'ENOTSUP')) throw new Error('symlink could not be created, so this check did not run');
      throw e;
    }
    const r = await run(['lint', sub]);
    eq(r.code, 1, 'exit');
    if (!/refusing a clean result/.test(r.stderr)) throw new Error(r.stderr);
  });
  // --- new lint capabilities: --json, directories, stdin, the shipped example ---
  check('lint --json on a clean file exits 0 and parses to ok:true', async () => {
    const p = lintFile('jsonok.dispatch.md', '# d\n\n## Research grounding\n1. **A finding.** Huang et al. 2023 (arXiv:2310.01798). Implication.\n');
    const r = await run(['lint', '--json', p]);
    eq(r.code, 0, 'exit');
    const obj = JSON.parse(r.stdout);
    if (obj.ok !== true || obj.findingCount !== 1) throw new Error('bad json payload');
  });
  check('lint --json on a dirty file exits 1 with stable rule ids', async () => {
    const p = lintFile('jsonbad.dispatch.md', '# d\n\n## Research grounding\n1. **A finding.** 2024 (arXiv:2310.01798).\n');
    const r = await run(['lint', '--json', p]);
    eq(r.code, 1, 'exit');
    const obj = JSON.parse(r.stdout);
    if (obj.ok !== false) throw new Error('expected ok:false');
    if (!obj.problems.some((x) => x.rule === 'missing-author')) throw new Error('expected a missing-author rule id');
  });
  check('lint a directory of clean dispatches exits 0', async () => {
    const d = join(work, 'good-dir'); mkdirSync(d, { recursive: true });
    writeFileSync(join(d, 'a.dispatch.md'), '# a\n\n## Research grounding\n1. **F.** Huang et al. 2023 (arXiv:2310.01798). Impl.\n');
    writeFileSync(join(d, 'b.dispatch.md'), '# b\n\n## Research grounding\n1. **G.** Rajan 2025 (arXiv:2511.16708). Impl.\n');
    eq((await run(['lint', d])).code, 0, 'exit');
  });
  check('lint a directory with one bad dispatch exits 1', async () => {
    const d = join(work, 'mixed-dir'); mkdirSync(d, { recursive: true });
    writeFileSync(join(d, 'good.dispatch.md'), '# g\n\n## Research grounding\n1. **F.** Huang et al. 2023 (arXiv:2310.01798). Impl.\n');
    writeFileSync(join(d, 'bad.dispatch.md'), '# b\n\n## Research grounding\n1. **F.** 2024 (arXiv:2310.01798).\n');
    eq((await run(['lint', d])).code, 1, 'exit');
  });
  check('lint an empty directory exits 2', async () => {
    const d = join(work, 'empty-dir'); mkdirSync(d, { recursive: true });
    const r = await run(['lint', d]);
    eq(r.code, 2, 'exit');
    if (!/no \.dispatch\.md/.test(r.stderr)) throw new Error('expected "no .dispatch.md"');
  });
  check('lint reads a clean dispatch from stdin (exit 0)', async () => {
    const r = await run(['lint', '-'], { input: '# d\n\n## Research grounding\n1. **F.** Huang et al. 2023 (arXiv:2310.01798). Impl.\n' });
    eq(r.code, 0, 'exit');
  });
  check('lint reads a dirty dispatch from stdin (exit 1)', async () => {
    const r = await run(['lint', '-'], { input: '# d\n\n## Research grounding\n1. **Studies show it.** Foo 2024 (arXiv:2310.01798).\n' });
    eq(r.code, 1, 'exit');
  });
  check('new stamps methodology provenance', async () => {
    const r = await run(['new', 'prov'], { cwd: work });
    eq(r.code, 0, 'exit');
    const body = readFileSync(join(work, 'prov.dispatch.md'), 'utf8');
    if (!/study-swarm v\d+\.\d+\.\d+ · protocol-sha256:[0-9a-f]{16}/.test(body)) throw new Error('no provenance stamp');
    const proto = readFileSync(resolve(__dirname, '../PROTOCOL.md'), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').normalize('NFC');
    const prefix = createHash('sha256').update(proto).digest('hex').slice(0, 16);
    if (!body.includes(`protocol-sha256:${prefix}`)) throw new Error(`stamp is not the PROTOCOL.md prefix ${prefix}`);
  });
  check('the shipped worked example lints clean (exit 0)', async () => {
    const ex = resolve(__dirname, '../examples/study-swarm-self.dispatch.md');
    eq((await run(['lint', ex])).code, 0, 'exit');
  });
  check('the worked example satisfies the roleos handoff contract (one id per finding)', async () => {
    const ex = resolve(__dirname, '../examples/study-swarm-self.dispatch.md');
    const r = await run(['lint', '--json', ex]);
    eq(r.code, 0, 'exit');
    const obj = JSON.parse(r.stdout);
    if (!obj.findings.length) throw new Error('no findings parsed');
    for (const f of obj.findings) if (!f.identifier) throw new Error(`finding ${f.finding} has no resolvable identifier`);
  });
  // ReDoS guard: the AUTHOR regex must be linear-time. A long capitalized/`and`-joined author
  // run with no trailing year is the catastrophic-backtracking input; it must lint (exit 1 for the
  // malformed finding) FAST, not hang the CI-gating command.
  check('lint does not catastrophically backtrack on a long author run (ReDoS guard, exit 1, fast)', async () => {
    const many = Array.from({ length: 40 }, () => 'Word').join(' and ');
    const p = lintFile('redos.dispatch.md', `# d\n\n## Research grounding\n1. **A finding** ${many} with no year here.\n`);
    const t0 = Date.now();
    const r = await run(['lint', p], { timeout: 8000 });
    const ms = Date.now() - t0;
    eq(r.code, 1, 'exit');
    if (ms > 4000) throw new Error(`lint took ${ms}ms on a long author run — possible catastrophic backtracking`);
  });
  check('lint flags a finding with an author + year but no identifier (missing-id, exit 1)', async () => {
    const p = lintFile('noid.dispatch.md', '# d\n\n## Research grounding\n1. **A finding.** Huang et al. 2023. No identifier here.\n');
    const r = await run(['lint', '--json', p]);
    eq(r.code, 1, 'exit');
    if (!JSON.parse(r.stdout).problems.some((x) => x.rule === 'missing-id')) throw new Error('expected a missing-id rule id');
  });
  check('lint flags a present-but-empty Research grounding section (no-findings, exit 1)', async () => {
    const p = lintFile('emptysection.dispatch.md', '# d\n\n## Research grounding\n\n## Next section\ntext\n');
    const r = await run(['lint', p]);
    eq(r.code, 1, 'exit');
    if (!/no numbered findings/.test(r.stderr)) throw new Error('expected "no numbered findings"');
  });
  check('lint accepts a bare RFC number as a resolvable identifier (exit 0)', async () => {
    const p = lintFile('rfc.dispatch.md', '# d\n\n## Research grounding\n1. **A finding.** Cooper et al. 2008 (RFC 5280). Implication.\n');
    eq((await run(['lint', p])).code, 0, 'exit');
  });
  check('lint does not accept a URL path segment as a year (missing-year, exit 1, year not leaked)', async () => {
    const p = lintFile('urlyear.dispatch.md', '# d\n\n## Research grounding\n1. **A finding by Smith and colleagues.** (https://example.org/2019/paper). Implication.\n');
    const r = await run(['lint', '--json', p]);
    eq(r.code, 1, 'exit');
    const obj = JSON.parse(r.stdout);
    if (!obj.problems.some((x) => x.rule === 'missing-year')) throw new Error('expected missing-year');
    if (obj.findings[0].year !== null) throw new Error(`URL digits leaked into parsed year: ${obj.findings[0].year}`);
  });
  check('lint --json on multiple files emits the {ok,files} wrapper (exit 1)', async () => {
    const a = lintFile('mf-good.dispatch.md', '# a\n\n## Research grounding\n1. **F.** Huang et al. 2023 (arXiv:2310.01798). Impl.\n');
    const b = lintFile('mf-bad.dispatch.md', '# b\n\n## Research grounding\n1. **F.** 2024 (arXiv:2310.01798).\n');
    const r = await run(['lint', '--json', a, b]);
    eq(r.code, 1, 'exit');
    const obj = JSON.parse(r.stdout);
    if (obj.ok !== false || !Array.isArray(obj.files) || obj.files.length !== 2) throw new Error('bad multi-file {ok,files} wrapper');
    if (typeof obj.files[0].ok !== 'boolean') throw new Error('per-file ok flag missing');
  });
  // FG-03: the --json envelope carries a versioned schema handle for machine consumers.
  check('lint --json carries schema + study_swarm_version (FG-03)', async () => {
    const p = lintFile('sch.dispatch.md', '# d\n\n## Research grounding\n1. **F.** Huang et al. 2023 (arXiv:2310.01798). Impl.\n');
    const obj = JSON.parse((await run(['lint', '--json', p])).stdout);
    if (obj.schema !== 'study-swarm.lint/v1') throw new Error(`bad lint schema: ${obj.schema}`);
    if (!/^\d+\.\d+\.\d+/.test(obj.study_swarm_version || '')) throw new Error('missing study_swarm_version');
  });
  // H1: a failing lint prints a "fix and re-run" trailer, not just the raw problem list.
  check('lint failure prints a fix-and-re-run nudge (H1)', async () => {
    const p = lintFile('nudge.dispatch.md', '# d\n\n## Research grounding\n1. **F.** 2024 (arXiv:2310.01798).\n');
    const r = await run(['lint', p]);
    eq(r.code, 1, 'exit');
    if (!/re-run study-swarm lint/.test(r.stderr)) throw new Error('missing fix-and-re-run nudge');
  });
  // --- FG-01: lint --strict orphan-citation detection ---
  const STRICT_OK = '# d\n\n## Research grounding\n1. **A.** Huang et al. 2023 (arXiv:2310.01798). Impl.\n2. **B.** Kim 2025 (arXiv:2506.07962). Impl.\n\n## Step 5 — Architecture\n- **C1 — choice one.** (findings 1, 2)\n';
  check('lint --strict passes when every finding is connected in Step 5 (exit 0)', async () => {
    eq((await run(['lint', '--strict', lintFile('strictok.dispatch.md', STRICT_OK)])).code, 0, 'exit');
  });
  check('lint --strict flags an orphan finding (exit 1, orphan-citation rule)', async () => {
    const p = lintFile('orphan.dispatch.md', '# d\n\n## Research grounding\n1. **A.** Huang et al. 2023 (arXiv:2310.01798). Impl.\n2. **B.** Kim 2025 (arXiv:2506.07962). Impl.\n\n## Step 5 — Architecture\n- **C1 — choice.** (finding 1)\n');
    const r = await run(['lint', '--json', '--strict', p]);
    eq(r.code, 1, 'exit');
    const obj = JSON.parse(r.stdout);
    if (!obj.problems.some((x) => x.rule === 'orphan-citation' && x.finding === 2)) throw new Error('expected orphan-citation on finding 2');
  });
  check('default lint (no --strict) does NOT flag orphans — the CI gate is unchanged', async () => {
    const p = lintFile('orphan2.dispatch.md', '# d\n\n## Research grounding\n1. **A.** Huang et al. 2023 (arXiv:2310.01798). Impl.\n2. **B.** Kim 2025 (arXiv:2506.07962). Impl.\n\n## Step 5 — Architecture\n- **C1 — choice.** (finding 1)\n');
    eq((await run(['lint', p])).code, 0, 'exit');
  });
  check('lint --strict connects a finding by AUTHOR token, not just number (exit 0)', async () => {
    const p = lintFile('bytoken.dispatch.md', '# d\n\n## Research grounding\n1. **A.** Huang et al. 2023 (arXiv:2310.01798). Impl.\n\n## Step 5 — Architecture\n- **C1 — the design follows Huang here.** no number, author only\n');
    eq((await run(['lint', '--strict', p])).code, 0, 'exit');
  });
  check('lint --strict connects a hyphenated surname referenced by its first component (exit 0)', async () => {
    const p = lintFile('hyphen.dispatch.md', '# d\n\n## Research grounding\n1. **A.** Garcia-Molina & Salem 1987 (DOI:10.1145/38713.38742). Impl.\n\n## Step 5 — Architecture\n- **C1 — the saga model per Garcia.** no number\n');
    eq((await run(['lint', '--strict', p])).code, 0, 'exit');
  });
  check('lint --strict flags a missing Step 5 section (no-step5, exit 1)', async () => {
    const p = lintFile('nostep5.dispatch.md', '# d\n\n## Research grounding\n1. **A.** Huang et al. 2023 (arXiv:2310.01798). Impl.\n');
    const r = await run(['lint', '--json', '--strict', p]);
    eq(r.code, 1, 'exit');
    if (!JSON.parse(r.stdout).problems.some((x) => x.rule === 'no-step5')) throw new Error('expected no-step5 rule');
  });
  check('all four shipped example dispatches are --strict clean (exemplary, exit 0)', async () => {
    for (const ex of ['self', 'v1_1', 'lock', 'canon-rollback']) {
      const p = resolve(__dirname, `../examples/study-swarm-${ex}.dispatch.md`);
      eq((await run(['lint', '--strict', p])).code, 0, `${ex} --strict`);
    }
  });

  // --- lock: dispatch.lock.json (the PIN_PER_STEP feature) ---
  const DISPATCH_TEXT = '# demo dispatch\n\n## Research grounding\n1. **F.** Huang et al. 2023 (arXiv:2310.01798). Impl.\n';
  const baseOrch = () => ({
    steps: [
      { question_id: 'Q1', resolved_model: 'claude-opus-4-8', prompt: 'PROMPT ONE bytes', tool_schema: { type: 'object', properties: { a: { type: 'string' } } }, schema_dialect: 'https://json-schema.org/draft/2020-12/schema', output: 'OUTPUT ONE' },
      { question_id: 'Q2', resolved_model: 'claude-opus-4-8', prompt: 'PROMPT TWO bytes', tool_schema: { type: 'object' } },
    ],
    verification: { runner: 'roleos verify-citations', receipt_id: 'prism-test', receipt_chain_sha256: 'deadbeef' },
  });
  let lockFixtureId = 0;
  const makeLockFixture = () => {
    const lockDir = join(work, `lockdir-${++lockFixtureId}`);
    mkdirSync(lockDir, { recursive: true });
    const dPath = join(lockDir, 'demo.dispatch.md');
    const orchPath = join(lockDir, 'demo.orchestration.json');
    const lockJsonPath = join(lockDir, 'demo.lock.json');
    const writeFixtures = (orch = baseOrch()) => {
      writeFileSync(dPath, DISPATCH_TEXT);
      writeFileSync(orchPath, JSON.stringify(orch));
    };
    const buildClean = async () => {
      writeFixtures(baseOrch());
      return run(['lock', dPath, '--from', orchPath]);
    };
    return { lockDir, dPath, orchPath, lockJsonPath, writeFixtures, buildClean };
  };

  check('lock requires --from to build (exit 2)', async () => {
    const { dPath, writeFixtures } = makeLockFixture();
    writeFixtures(baseOrch());
    eq((await run(['lock', dPath])).code, 2, 'exit');
  });
  check('lock --from a missing orchestration file exits 2', async () => {
    const { lockDir, dPath, writeFixtures } = makeLockFixture();
    writeFixtures(baseOrch());
    const r = await run(['lock', dPath, '--from', join(lockDir, 'nope.json')]);
    eq(r.code, 2, 'exit');
    if (!/orchestration record not found/.test(r.stderr)) throw new Error('wrong message');
  });
  check('lock --from an invalid-JSON orchestration exits 2', async () => {
    const { lockDir, dPath, writeFixtures } = makeLockFixture();
    writeFixtures(baseOrch());
    const bad = join(lockDir, 'bad-orch.json'); writeFileSync(bad, 'not json{');
    const r = await run(['lock', dPath, '--from', bad]);
    eq(r.code, 2, 'exit');
    if (!/not valid JSON/.test(r.stderr)) throw new Error('wrong message');
  });
  // FG-05: lock --init scaffolds the orchestration record, and the raw scaffold builds a lock.
  check('lock --init scaffolds an orchestration.json that builds a lock (exit 0)', async () => {
    const d = join(work, 'lockinit'); mkdirSync(d, { recursive: true });
    const dp = join(d, 'x.dispatch.md'); writeFileSync(dp, DISPATCH_TEXT);
    eq((await run(['lock', '--init', dp])).code, 0, 'init exit');
    const op = join(d, 'x.orchestration.json');
    if (!existsSync(op)) throw new Error('orchestration scaffold not created');
    eq((await run(['lock', dp, '--from', op])).code, 0, 'scaffold builds a lock');
  });
  check('lock --init refuses to overwrite (exit 2)', async () => {
    const d = join(work, 'lockinit2'); mkdirSync(d, { recursive: true });
    const dp = join(d, 'x.dispatch.md'); writeFileSync(dp, DISPATCH_TEXT);
    await run(['lock', '--init', dp]);
    eq((await run(['lock', '--init', dp])).code, 2, 'exit');
  });
  check('lock --init on a nonexistent dispatch exits 2', async () => {
    eq((await run(['lock', '--init', join(work, 'no-such.dispatch.md')])).code, 2, 'exit');
  });
  // PH-05: a caller-supplied output_sha256 that is not an SRI digest is rejected where it enters.
  check('lock rejects a malformed output_sha256 at build time (PH-05, exit 2)', async () => {
    const d = join(work, 'badhash'); mkdirSync(d, { recursive: true });
    const dp = join(d, 'x.dispatch.md'); writeFileSync(dp, DISPATCH_TEXT);
    const op = join(d, 'x.orchestration.json');
    writeFileSync(op, JSON.stringify({ steps: [{ question_id: 'Q1', resolved_model: 'claude-opus-4-8', prompt: 'P', tool_schema: { type: 'object' }, output_sha256: 'TODO' }] }));
    const r = await run(['lock', dp, '--from', op]);
    eq(r.code, 2, 'exit');
    if (!/output_sha256/.test(r.stderr)) throw new Error('expected output_sha256 rejection');
  });
  check('lock rejects an output_sha256 that does not match the output bytes (exit 2)', async () => {
    const d = join(work, 'bothhash'); mkdirSync(d, { recursive: true });
    const dp = join(d, 'x.dispatch.md'); writeFileSync(dp, DISPATCH_TEXT);
    const op = join(d, 'x.orchestration.json');
    const fake = 'sha256-' + Buffer.from('x'.repeat(32)).toString('base64');
    writeFileSync(op, JSON.stringify({ steps: [{ question_id: 'Q1', resolved_model: 'm', prompt: 'P', tool_schema: { type: 'object' }, output: 'hello', output_sha256: fake }] }));
    const r = await run(['lock', dp, '--from', op]);
    eq(r.code, 2, 'exit');
    if (!/does not match/.test(r.stderr)) throw new Error(r.stderr);
  });
  check('lock rejects a tool_schema that is not a JSON object (exit 2)', async () => {
    const d = join(work, 'badschema'); mkdirSync(d, { recursive: true });
    const dp = join(d, 'x.dispatch.md'); writeFileSync(dp, DISPATCH_TEXT);
    const op = join(d, 'x.orchestration.json');
    writeFileSync(op, JSON.stringify({ steps: [{ question_id: 'Q1', resolved_model: 'm', prompt: 'P', tool_schema: 'not-a-schema' }] }));
    const r = await run(['lock', dp, '--from', op]);
    eq(r.code, 2, 'exit');
    if (!/tool_schema must be a JSON object/.test(r.stderr)) throw new Error(r.stderr);
  });
  check('lock rejects a non-string output_sha256 (exit 2)', async () => {
    const d = join(work, 'objhash'); mkdirSync(d, { recursive: true });
    const dp = join(d, 'x.dispatch.md'); writeFileSync(dp, DISPATCH_TEXT);
    const op = join(d, 'x.orchestration.json');
    writeFileSync(op, JSON.stringify({ steps: [{ question_id: 'Q1', resolved_model: 'm', prompt: 'P', tool_schema: { type: 'object' }, output_sha256: { sha: 'nope' } }] }));
    const r = await run(['lock', dp, '--from', op]);
    eq(r.code, 2, 'exit');
    if (!/output_sha256 must be a string/.test(r.stderr)) throw new Error(r.stderr);
  });
  check('lock rejects a non-string resolved_model (exit 2)', async () => {
    const d = join(work, 'objmodel'); mkdirSync(d, { recursive: true });
    const dp = join(d, 'x.dispatch.md'); writeFileSync(dp, DISPATCH_TEXT);
    const op = join(d, 'x.orchestration.json');
    writeFileSync(op, JSON.stringify({ steps: [{ question_id: 'Q1', resolved_model: { id: 'm' }, prompt: 'P', tool_schema: { type: 'object' } }] }));
    const r = await run(['lock', dp, '--from', op]);
    eq(r.code, 2, 'exit');
    if (!/resolved_model/.test(r.stderr)) throw new Error(r.stderr);
  });
  // FG-06: a prompt whose text equals a schema's canonical JSON must NOT collide (domain separation).
  check('domain separation: a prompt equal to a schema JCS does not collide, and the lock is v2 (FG-06)', async () => {
    const d = join(work, 'domsep'); mkdirSync(d, { recursive: true });
    const dp = join(d, 'x.dispatch.md'); writeFileSync(dp, DISPATCH_TEXT);
    const op = join(d, 'x.orchestration.json');
    writeFileSync(op, JSON.stringify({ steps: [{ question_id: 'Q1', resolved_model: 'claude-opus-4-8', prompt: '{}', tool_schema: {} }] }));
    eq((await run(['lock', dp, '--from', op])).code, 0, 'build');
    const lock = JSON.parse(readFileSync(join(d, 'x.lock.json'), 'utf8'));
    if (lock.schema !== 'dispatch.lock/v2') throw new Error(`expected dispatch.lock/v2, got ${lock.schema}`);
    if (lock.steps[0].prompt_sha256 === lock.steps[0].tool_schema_sha256) throw new Error('text/jcs digests collided — domain separation failed');
  });
  // PH-04: a stale-schema (v1) lock verifies as "regenerate", not a confusing hash mismatch.
  check('lock --verify on a stale-schema lock says regenerate, not hash mismatch (PH-04, exit 1)', async () => {
    const { dPath, lockJsonPath, buildClean } = makeLockFixture();
    await buildClean();
    const lock = JSON.parse(readFileSync(lockJsonPath, 'utf8'));
    lock.schema = 'dispatch.lock/v1'; // forge an old schema string
    writeFileSync(lockJsonPath, JSON.stringify(lock, null, 2));
    const r = await run(['lock', '--verify', dPath]);
    eq(r.code, 1, 'exit');
    if (!/regenerate/.test(r.stderr) || !/schema/.test(r.stderr)) throw new Error('expected a schema-regenerate message');
    if (/lock_sha256 mismatch/.test(r.stderr)) throw new Error('should not surface as a hash mismatch');
  });
  check('lock builds a lock.json (exit 0) pinning model + prompt + tool-schema + output hashes', async () => {
    const { dPath, orchPath, lockJsonPath, writeFixtures } = makeLockFixture();
    writeFixtures(baseOrch());
    const r = await run(['lock', dPath, '--from', orchPath]);
    eq(r.code, 0, 'exit');
    if (!existsSync(lockJsonPath)) throw new Error('lock.json not created');
    const lock = JSON.parse(readFileSync(lockJsonPath, 'utf8'));
    if (!/^sha256-/.test(lock.lock_sha256)) throw new Error('no lock_sha256');
    if (lock.steps.length !== 2) throw new Error('wrong step count');
    const s = lock.steps[0];
    for (const k of ['prompt_sha256', 'tool_schema_sha256', 'output_sha256']) {
      if (!/^sha256-/.test(s[k])) throw new Error(`step missing ${k}`);
    }
    if (s.resolved_model !== 'claude-opus-4-8') throw new Error('resolved_model not pinned');
  });
  check('lock build is deterministic (same inputs -> same lock_sha256)', async () => {
    const { lockJsonPath, buildClean } = makeLockFixture();
    // Hermetic: build both locks inside this check so `first` never depends on state a prior
    // check happened to leave on disk (a reorder or an intervening fixture edit could stale it).
    await buildClean();
    const first = JSON.parse(readFileSync(lockJsonPath, 'utf8')).lock_sha256;
    await buildClean();
    const second = JSON.parse(readFileSync(lockJsonPath, 'utf8')).lock_sha256;
    if (first !== second) throw new Error(`nondeterministic: ${first} != ${second}`);
  });
  check('lock --verify passes a clean lock with --from (exit 0)', async () => {
    const { dPath, orchPath, buildClean } = makeLockFixture();
    await buildClean();
    eq((await run(['lock', '--verify', dPath, '--from', orchPath])).code, 0, 'exit');
  });
  check('lock --verify self-integrity passes without --from (exit 0)', async () => {
    const { dPath, buildClean } = makeLockFixture();
    await buildClean();
    eq((await run(['lock', '--verify', dPath])).code, 0, 'exit');
  });
  // THE drift meta-test — a lock that can't go RED is theater. Each class must fail closed.
  check('lock --verify goes RED when a pinned PROMPT drifts (exit 1)', async () => {
    const { dPath, orchPath, buildClean } = makeLockFixture();
    await buildClean();
    const o = baseOrch(); o.steps[0].prompt = 'PROMPT ONE bytes!'; // one byte changed
    writeFileSync(orchPath, JSON.stringify(o));
    const r = await run(['lock', '--verify', dPath, '--from', orchPath]);
    eq(r.code, 1, 'exit');
    if (!/drift/i.test(r.stderr)) throw new Error('no drift message');
    if (!/prompt_sha256/.test(r.stderr)) throw new Error('did not name prompt_sha256 drift');
  });
  check('lock --verify goes RED when the OUTPUT drifts (exit 1)', async () => {
    const { dPath, orchPath, buildClean } = makeLockFixture();
    await buildClean();
    const o = baseOrch(); o.steps[0].output = 'OUTPUT ONE changed';
    writeFileSync(orchPath, JSON.stringify(o));
    const r = await run(['lock', '--verify', dPath, '--from', orchPath]);
    eq(r.code, 1, 'exit');
    if (!/output_sha256/.test(r.stderr)) throw new Error('did not name output_sha256 drift');
  });
  check('lock --verify goes RED when the resolved MODEL drifts (alias swap, exit 1)', async () => {
    const { dPath, orchPath, buildClean } = makeLockFixture();
    await buildClean();
    const o = baseOrch(); o.steps[0].resolved_model = 'opus'; // alias instead of resolved id
    writeFileSync(orchPath, JSON.stringify(o));
    eq((await run(['lock', '--verify', dPath, '--from', orchPath])).code, 1, 'exit');
  });
  check('lock --verify goes RED when the DISPATCH text drifts (exit 1)', async () => {
    const { dPath, orchPath, buildClean } = makeLockFixture();
    await buildClean();
    writeFileSync(dPath, DISPATCH_TEXT.replace('demo dispatch', 'demo dispatch EDITED'));
    const r = await run(['lock', '--verify', dPath, '--from', orchPath]);
    eq(r.code, 1, 'exit');
    if (!/dispatch_sha256/.test(r.stderr)) throw new Error('did not name dispatch_sha256 drift');
  });
  check('lock --verify goes RED when the LOCK FILE is tampered (self-integrity, exit 1)', async () => {
    const { dPath, lockJsonPath, buildClean } = makeLockFixture();
    await buildClean();
    const lock = JSON.parse(readFileSync(lockJsonPath, 'utf8'));
    lock.steps[0].prompt_sha256 = 'sha256-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA='; // forge a hash, leave lock_sha256
    writeFileSync(lockJsonPath, JSON.stringify(lock, null, 2));
    const r = await run(['lock', '--verify', dPath]); // no --from -> pure self-integrity
    eq(r.code, 1, 'exit');
    if (!/lock_sha256 mismatch/.test(r.stderr)) throw new Error('did not catch the lock-file tamper');
  });
  check('lock --verify with no lock present exits 2 (usage)', async () => {
    const empty = join(work, 'nolockdir'); mkdirSync(empty, { recursive: true });
    const d2 = join(empty, 'x.dispatch.md'); writeFileSync(d2, DISPATCH_TEXT);
    eq((await run(['lock', '--verify', d2])).code, 2, 'exit');
  });
  check('lock --verify is line-ending invariant (CRLF dispatch verifies an LF-built lock)', async () => {
    const { dPath, orchPath, buildClean } = makeLockFixture();
    await buildClean();                                          // LF fixtures -> lock built from LF
    writeFileSync(dPath, readFileSync(dPath, 'utf8').replace(/\n/g, '\r\n')); // same content, CRLF
    eq((await run(['lock', '--verify', dPath, '--from', orchPath])).code, 0, 'exit'); // must STILL pass
  });
  check('lock prompt hashing is newline-normalized (CRLF prompt hashes == LF prompt)', async () => {
    const { dPath, orchPath, lockJsonPath } = makeLockFixture();
    writeFileSync(dPath, DISPATCH_TEXT);
    const lf = baseOrch(); lf.steps[0].prompt = 'line A\nline B';
    writeFileSync(orchPath, JSON.stringify(lf)); await run(['lock', dPath, '--from', orchPath]);
    const lfHash = JSON.parse(readFileSync(lockJsonPath, 'utf8')).steps[0].prompt_sha256;
    const crlf = baseOrch(); crlf.steps[0].prompt = 'line A\r\nline B';
    writeFileSync(orchPath, JSON.stringify(crlf)); await run(['lock', dPath, '--from', orchPath]);
    const crlfHash = JSON.parse(readFileSync(lockJsonPath, 'utf8')).steps[0].prompt_sha256;
    if (lfHash !== crlfHash) throw new Error(`prompt hash not newline-invariant: ${lfHash} != ${crlfHash}`);
  });
  check('the shipped example lock verifies clean against its orchestration (exit 0)', async () => {
    const exD = resolve(__dirname, '../examples/study-swarm-lock.dispatch.md');
    const exO = resolve(__dirname, '../examples/study-swarm-lock.orchestration.json');
    eq((await run(['lock', '--verify', exD, '--from', exO])).code, 0, 'exit');
  });

  // --- canon-rollback: the requalify_dependent_slices compensator ---
  // Helpers: a dispatch citing a given identifier, and JSON readers for the sidecar/receipt.
  const GROUND = (id) => `## Research grounding\n1. **A finding.** Zhu et al. 2024 (${id}). Implication.\n`;
  const readJson = (p) => JSON.parse(readFileSync(p, 'utf8'));
  const FIND_ID = 'arXiv:2402.15089'; // a real id; matched case- and form-insensitively (normIdent)

  check('withdraw requires --reason (exit 2)', async () => {
    const d = join(work, 'wd1'); mkdirSync(d, { recursive: true });
    writeFileSync(join(d, 'a.dispatch.md'), '# a\n\n' + GROUND(FIND_ID));
    eq((await run(['withdraw', FIND_ID, '--from', d])).code, 2, 'exit');
  });
  check('withdraw rejects an off-enum --reason (exit 2)', async () => {
    const d = join(work, 'wd2'); mkdirSync(d, { recursive: true });
    writeFileSync(join(d, 'a.dispatch.md'), '# a\n\n' + GROUND(FIND_ID));
    eq((await run(['withdraw', FIND_ID, '--reason', 'bogus', '--from', d])).code, 2, 'exit');
  });
  check('withdraw on an id no dispatch cites (exit 2)', async () => {
    const d = join(work, 'wd3'); mkdirSync(d, { recursive: true });
    writeFileSync(join(d, 'a.dispatch.md'), '# a\n\n' + GROUND('arXiv:2310.01798'));
    eq((await run(['withdraw', FIND_ID, '--reason', 'retracted', '--from', d])).code, 2, 'exit');
  });

  // THE ROLLBACK META-TEST — a compensator that can't flag + gate is theater. Two dispatches cite
  // the SAME id (in DIFFERENT citation forms): withdraw flags BOTH and check goes RED; re-ground one
  // and it goes GREEN while the other stays RED. (testing-os "prove the gate goes red", for rollback.)
  check('ROLLBACK META-TEST: withdraw flags every dependent, check goes RED, re-ground one -> GREEN while the other stays RED', async () => {
    const c = join(work, 'rollback'); mkdirSync(c, { recursive: true });
    // alpha cites the bare arXiv id; beta cites the arxiv.org URL form (+version) — normIdent unifies them.
    writeFileSync(join(c, 'alpha.dispatch.md'), '# alpha\n\n## Research grounding\n1. **A.** Huang et al. 2023 (arXiv:2310.01798). Impl.\n2. **Shared.** Zhu et al. 2024 (arXiv:2402.15089). Impl.\n');
    writeFileSync(join(c, 'beta.dispatch.md'), '# beta\n\n## Research grounding\n1. **Shared via URL form.** Zhu et al. 2024 (https://arxiv.org/abs/2402.15089v2). Impl.\n');
    // 1) withdraw flags BOTH (cross-form match) and emits a receipt naming both dependents.
    const rcp = join(c, 'receipt.json');
    const w = await run(['withdraw', FIND_ID, '--reason', 'misattributed', '--detail', 'Fang -> Zhu', '--from', c, '--receipt', rcp]);
    eq(w.code, 0, 'withdraw exit');
    if (!/you may have relied/i.test(w.stdout) || !/--mode removed/.test(w.stdout) || !/--mode regrounded/.test(w.stdout)) throw new Error('withdraw output does not name the two resolve modes');
    if (!existsSync(join(c, 'alpha.withdrawn.json')) || !existsSync(join(c, 'beta.withdrawn.json'))) throw new Error('both sidecars not written');
    const receipt = readJson(rcp);
    if (receipt.dependents.length !== 2) throw new Error(`receipt should name 2 dependents, got ${receipt.dependents.length}`);
    if (!/^sha256-/.test(receipt.receipt_sha256)) throw new Error('receipt not content-addressed');
    // 2) the gate is RED for the whole corpus (2 unresolved).
    eq((await run(['requalify', '--check', c])).code, 1, 'check RED with 2 unresolved');
    // 3) re-ground alpha by REMOVING the finding, then resolve --mode removed.
    writeFileSync(join(c, 'alpha.dispatch.md'), '# alpha\n\n## Research grounding\n1. **A.** Huang et al. 2023 (arXiv:2310.01798). Impl.\n');
    eq((await run(['requalify', '--resolve', join(c, 'alpha.dispatch.md'), FIND_ID, '--mode', 'removed'])).code, 0, 'resolve removed exit');
    // 4) alpha is now GREEN; the corpus is still RED because beta is unresolved.
    eq((await run(['requalify', '--check', join(c, 'alpha.withdrawn.json')])).code, 0, 'alpha GREEN');
    const corpusCheck = await run(['requalify', '--check', c]);
    eq(corpusCheck.code, 1, 'corpus still RED (beta unresolved)');
    if (!/beta\.dispatch\.md/.test(corpusCheck.stderr)) throw new Error('RED check should still name beta');
    if (/alpha\.dispatch\.md/.test(corpusCheck.stderr)) throw new Error('alpha should no longer be flagged');
    // post-state assertions on the sidecars themselves
    const a = readJson(join(c, 'alpha.withdrawn.json'));
    const b = readJson(join(c, 'beta.withdrawn.json'));
    if (a.withdrawals[0].status !== 'resolved' || a.withdrawals[0].resolution.mode !== 'removed') throw new Error('alpha not resolved/removed');
    if (b.withdrawals[0].status !== 'withdrawn') throw new Error('beta should still be withdrawn');
  });

  check('resolve --mode removed FAILS while the finding is still present (fail-closed, exit 1)', async () => {
    const c = join(work, 'res-guard'); mkdirSync(c, { recursive: true });
    writeFileSync(join(c, 'a.dispatch.md'), '# a\n\n' + GROUND(FIND_ID));
    await run(['withdraw', FIND_ID, '--reason', 'retracted', '--from', c]);
    eq((await run(['requalify', '--resolve', join(c, 'a.dispatch.md'), FIND_ID, '--mode', 'removed'])).code, 1, 'exit');
  });
  check('resolve --mode regrounded requires --note (exit 2), succeeds with one (exit 0)', async () => {
    const c = join(work, 're-ground'); mkdirSync(c, { recursive: true });
    writeFileSync(join(c, 'a.dispatch.md'), '# a\n\n' + GROUND(FIND_ID));
    await run(['withdraw', FIND_ID, '--reason', 'misattributed', '--from', c]);
    eq((await run(['requalify', '--resolve', join(c, 'a.dispatch.md'), FIND_ID, '--mode', 'regrounded'])).code, 2, 'no --note exit');
    eq((await run(['requalify', '--resolve', join(c, 'a.dispatch.md'), FIND_ID, '--mode', 'regrounded', '--note', 'prism receipt X, re-verified clean'])).code, 0, 'with --note exit');
  });
  check('resolve is idempotent (re-running is a no-op, version unchanged, exit 0)', async () => {
    const c = join(work, 'idem'); mkdirSync(c, { recursive: true });
    writeFileSync(join(c, 'a.dispatch.md'), '# a\n\n' + GROUND('arXiv:2310.01798'));
    await run(['withdraw', 'arXiv:2310.01798', '--reason', 'fabricated', '--from', c]);
    // remove and resolve
    writeFileSync(join(c, 'a.dispatch.md'), '# a\n\n## Research grounding\n1. **Other.** Rajan 2025 (arXiv:2511.16708). Impl.\n');
    eq((await run(['requalify', '--resolve', join(c, 'a.dispatch.md'), 'arXiv:2310.01798', '--mode', 'removed'])).code, 0, 'first resolve');
    const v1 = readJson(join(c, 'a.withdrawn.json')).version;
    eq((await run(['requalify', '--resolve', join(c, 'a.dispatch.md'), 'arXiv:2310.01798', '--mode', 'removed'])).code, 0, 'second resolve (no-op)');
    const v2 = readJson(join(c, 'a.withdrawn.json')).version;
    if (v1 !== v2) throw new Error(`idempotent resolve bumped version: ${v1} -> ${v2}`);
  });
  check('withdraw is deterministic + idempotent (same inputs -> same receipt_sha256)', async () => {
    const c = join(work, 'det'); mkdirSync(c, { recursive: true });
    writeFileSync(join(c, 'a.dispatch.md'), '# a\n\n' + GROUND(FIND_ID));
    const h1 = JSON.parse((await run(['withdraw', FIND_ID, '--reason', 'retracted', '--from', c, '--json'])).stdout).receipt_sha256;
    const h2 = JSON.parse((await run(['withdraw', FIND_ID, '--reason', 'retracted', '--from', c, '--json'])).stdout).receipt_sha256;
    if (h1 !== h2) throw new Error(`nondeterministic receipt: ${h1} != ${h2}`);
  });
  check('requalify --check catches a hand-edited sidecar (self-integrity, RED)', async () => {
    const c = join(work, 'tamper'); mkdirSync(c, { recursive: true });
    writeFileSync(join(c, 'a.dispatch.md'), '# a\n\n' + GROUND(FIND_ID));
    await run(['withdraw', FIND_ID, '--reason', 'retracted', '--from', c]);
    const p = join(c, 'a.withdrawn.json');
    const o = readJson(p); o.withdrawals[0].status = 'resolved'; // forge a clear, leave the hash stale
    writeFileSync(p, JSON.stringify(o, null, 2));
    const r = await run(['requalify', '--check', c]);
    eq(r.code, 1, 'exit');
    if (!/self-integrity/.test(r.stderr)) throw new Error('did not catch the sidecar tamper');
    const again = await run(['withdraw', FIND_ID, '--reason', 'retracted', '--from', c]);
    eq(again.code, 1, 'withdraw over a tampered sidecar');
    if (!/self-integrity/.test(again.stderr)) throw new Error(again.stderr);
  });
  check('withdraw is line-ending invariant (CRLF dispatch -> same receipt_sha256 as LF)', async () => {
    const body = '# a\n\n' + GROUND(FIND_ID);
    const lf = join(work, 'lf'); mkdirSync(join(lf, 'c'), { recursive: true });
    writeFileSync(join(lf, 'c', 'a.dispatch.md'), body);
    const hLf = JSON.parse((await run(['withdraw', FIND_ID, '--reason', 'retracted', '--from', join(lf, 'c'), '--json'])).stdout).receipt_sha256;
    const crlf = join(work, 'crlf'); mkdirSync(join(crlf, 'c'), { recursive: true });
    writeFileSync(join(crlf, 'c', 'a.dispatch.md'), body.replace(/\n/g, '\r\n')); // same content, CRLF
    const hCrlf = JSON.parse((await run(['withdraw', FIND_ID, '--reason', 'retracted', '--from', join(crlf, 'c'), '--json'])).stdout).receipt_sha256;
    if (hLf !== hCrlf) throw new Error(`receipt not line-ending invariant: ${hLf} != ${hCrlf}`);
  });
  // DECOMPOSE_BY_SECRETS boundary: the compensator works the VOLATILE evidence layer; the STABLE
  // lock is untouched. A withdraw + resolve must NOT disturb `lock --verify`.
  check('DECOMPOSE boundary: lock --verify is unaffected by withdraw + resolve', async () => {
    const c = join(work, 'decomp'); mkdirSync(c, { recursive: true });
    const dp = join(c, 'a.dispatch.md');
    writeFileSync(dp, '# a\n\n' + GROUND(FIND_ID));
    const op = join(c, 'a.orchestration.json');
    writeFileSync(op, JSON.stringify({
      steps: [{ question_id: 'Q1', resolved_model: 'claude-opus-4-8', prompt: 'P', tool_schema: { type: 'object' } }],
    }));
    eq((await run(['lock', dp, '--from', op])).code, 0, 'build lock');
    eq((await run(['lock', '--verify', dp, '--from', op])).code, 0, 'lock verifies before withdraw');
    eq((await run(['withdraw', FIND_ID, '--reason', 'misattributed', '--from', c])).code, 0, 'withdraw');
    eq((await run(['lock', '--verify', dp, '--from', op])).code, 0, 'lock STILL verifies after withdraw (stable layer untouched)');
    eq((await run(['requalify', '--resolve', dp, FIND_ID, '--mode', 'regrounded', '--note', 're-verified'])).code, 0, 'resolve');
    eq((await run(['lock', '--verify', dp, '--from', op])).code, 0, 'lock STILL verifies after resolve');
  });
  check('the shipped canon-rollback example lints clean (exit 0)', async () => {
    eq((await run(['lint', resolve(__dirname, '../examples/study-swarm-canon-rollback.dispatch.md')])).code, 0, 'exit');
  });
  check('the shipped canon-rollback example lock verifies clean (exit 0)', async () => {
    const exD = resolve(__dirname, '../examples/study-swarm-canon-rollback.dispatch.md');
    const exO = resolve(__dirname, '../examples/study-swarm-canon-rollback.orchestration.json');
    eq((await run(['lock', '--verify', exD, '--from', exO])).code, 0, 'exit');
  });
  check('requalify --resolve on an identifier with no flag exits 2', async () => {
    const c = join(work, 'req-noflag'); mkdirSync(c, { recursive: true });
    writeFileSync(join(c, 'a.dispatch.md'), '# a\n\n' + GROUND(FIND_ID));
    await run(['withdraw', FIND_ID, '--reason', 'retracted', '--from', c]);
    const r = await run(['requalify', '--resolve', join(c, 'a.dispatch.md'), 'arXiv:1111.22222', '--mode', 'removed']);
    eq(r.code, 2, 'exit');
    if (!/no evidence-withdrawn flag/.test(r.stderr)) throw new Error('wrong message');
  });
  check('requalify --check on a single unresolved sidecar FILE exits 1 (single-file RED path)', async () => {
    const c = join(work, 'req-single'); mkdirSync(c, { recursive: true });
    writeFileSync(join(c, 'a.dispatch.md'), '# a\n\n' + GROUND(FIND_ID));
    await run(['withdraw', FIND_ID, '--reason', 'retracted', '--from', c]);
    eq((await run(['requalify', '--check', join(c, 'a.withdrawn.json')])).code, 1, 'single-file RED');
  });
  check('requalify --check with no corpus arg exits 2', async () => eq((await run(['requalify', '--check'])).code, 2, 'exit'));
  check('requalify --check on a nonexistent corpus exits 2', async () => eq((await run(['requalify', '--check', join(work, 'no-such-dir')])).code, 2, 'exit'));
  // Guards the idempotency fix: an identical re-withdraw after the citation MOVED to a different
  // finding number must refresh the stored numbers, not be skipped as a stale no-op.
  check('re-withdraw after a citation moved refreshes the finding numbers', async () => {
    const c = join(work, 'moved'); mkdirSync(c, { recursive: true });
    const dp = join(c, 'a.dispatch.md');
    writeFileSync(dp, '# a\n\n## Research grounding\n1. **First.** Huang et al. 2023 (arXiv:2310.01798). Impl.\n2. **Shared.** Zhu et al. 2024 (' + FIND_ID + '). Impl.\n');
    await run(['withdraw', FIND_ID, '--reason', 'retracted', '--from', c]);
    if (JSON.stringify(readJson(join(c, 'a.withdrawn.json')).withdrawals[0].findings) !== '[2]') throw new Error('expected finding #2 initially');
    writeFileSync(dp, '# a\n\n## Research grounding\n1. **Shared.** Zhu et al. 2024 (' + FIND_ID + '). Impl.\n'); // citation now #1
    await run(['withdraw', FIND_ID, '--reason', 'retracted', '--from', c]); // same id+reason+detail, moved position
    const got = JSON.stringify(readJson(join(c, 'a.withdrawn.json')).withdrawals[0].findings);
    if (got !== '[1]') throw new Error(`stale finding numbers not refreshed: ${got}`);
  });
  check('withdraw --json emits the full receipt shape (schema, reason, dependents)', async () => {
    const c = join(work, 'wd-shape'); mkdirSync(c, { recursive: true });
    writeFileSync(join(c, 'a.dispatch.md'), '# a\n\n' + GROUND(FIND_ID));
    const obj = JSON.parse((await run(['withdraw', FIND_ID, '--reason', 'retracted', '--from', c, '--json'])).stdout);
    if (obj.schema !== 'withdrawal-receipt/v2') throw new Error('bad schema');
    if (obj.reason !== 'retracted') throw new Error('reason field missing');
    if (!Array.isArray(obj.dependents) || obj.dependents.length !== 1) throw new Error('dependents wrong');
    if (!obj.dependents[0].dispatch || !Array.isArray(obj.dependents[0].findings)) throw new Error('dependent shape wrong');
  });
  // FG-04: requalify --status is a read-only view (exit 0), with a versioned --json envelope.
  check('requalify --status is a read-only view (exit 0) with schema + totals + by_reason (FG-04)', async () => {
    const c = join(work, 'status'); mkdirSync(c, { recursive: true });
    writeFileSync(join(c, 'a.dispatch.md'), '# a\n\n' + GROUND(FIND_ID));
    await run(['withdraw', FIND_ID, '--reason', 'retracted', '--from', c]);
    eq((await run(['requalify', '--status', c])).code, 0, 'status is informational (exit 0)');
    const obj = JSON.parse((await run(['requalify', '--status', c, '--json'])).stdout);
    if (obj.schema !== 'study-swarm.status/v1') throw new Error('bad status schema');
    if (obj.totals.withdrawn !== 1 || obj.totals.resolved !== 0) throw new Error(`bad totals ${JSON.stringify(obj.totals)}`);
    if (obj.by_reason.retracted !== 1) throw new Error('bad by_reason');
  });
  check('requalify --status on a nonexistent corpus exits 2', async () => eq((await run(['requalify', '--status', join(work, 'no-status-dir')])).code, 2, 'exit'));
  // PH-01: a non-object (null) sidecar is a reported problem, not an undiagnosable crash.
  check('requalify --check on a null sidecar reports a problem, not a crash (PH-01, exit 1)', async () => {
    const c = join(work, 'nullsidecar'); mkdirSync(c, { recursive: true });
    writeFileSync(join(c, 'bad.withdrawn.json'), 'null'); // valid JSON, not an object
    const r = await run(['requalify', '--check', c]);
    eq(r.code, 1, 'exit');
    if (!/not a JSON object/.test(r.stderr)) throw new Error('expected a "not a JSON object" problem naming the file');
  });
  // H3: withdraw on an uncited id nudges toward lint + --from instead of a dead end.
  check('withdraw on an uncited id nudges toward lint / --from (H3, exit 2)', async () => {
    const c = join(work, 'h3'); mkdirSync(c, { recursive: true });
    writeFileSync(join(c, 'a.dispatch.md'), '# a\n\n' + GROUND('arXiv:2310.01798'));
    const r = await run(['withdraw', FIND_ID, '--reason', 'retracted', '--from', c]);
    eq(r.code, 2, 'exit');
    if (!/study-swarm lint/.test(r.stderr)) throw new Error('expected a lint nudge');
  });
  // H2: the --mode removed blocked-halt surfaces the two-way fork legibly.
  check('requalify --resolve --mode removed blocked message shows the two-way fork (H2, exit 1)', async () => {
    const c = join(work, 'h2'); mkdirSync(c, { recursive: true });
    writeFileSync(join(c, 'a.dispatch.md'), '# a\n\n' + GROUND(FIND_ID));
    await run(['withdraw', FIND_ID, '--reason', 'retracted', '--from', c]);
    const r = await run(['requalify', '--resolve', join(c, 'a.dispatch.md'), FIND_ID, '--mode', 'removed']);
    eq(r.code, 1, 'exit');
    if (!/Two ways forward/.test(r.stderr) || !/regrounded/.test(r.stderr)) throw new Error('expected the two-way fork message');
  });
  await runChecks();
} finally {
  rmSync(work, { recursive: true, force: true });
}

process.exit(ok ? 0 : 1);
