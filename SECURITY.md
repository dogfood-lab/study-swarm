# Security Policy

`study-swarm` is the study-swarm methodology (Markdown) plus a **thin, zero-dependency command-line tool**, published as the npm package `@dogfood-lab/study-swarm`. The CLI ships in the package (`bin/study-swarm.mjs`), so installing it exposes a `study-swarm` executable. It has **no runtime dependencies** and makes **no network or model calls** — the model-based verification the methodology describes (Step 4) is run by separate tools, not by this package.

## Threat Model

- **What it runs:** a small Node CLI (Node >= 18). `protocol`, `version`, and `help` only print text. `lint <path…>` **reads** the files (or stdin) you name. `new <slug>` **writes** exactly one file — `<slug>.dispatch.md` — in the current working directory, and refuses to overwrite an existing file; the slug is sanitized to a single filename (path separators replaced with `-`, pure-dots slugs rejected), so `new` cannot write outside the current directory. `lock`, `withdraw`, `requalify`, and `return` **read** the dispatch / orchestration / sidecar files you name and **write** JSON or Markdown artifacts at paths you supply: `<dispatch>.lock.json`, `<dispatch>.withdrawn.json`, `<stem>.results.md` / `<stem>.results.json`, and (for `withdraw --receipt <path>`) a receipt at the exact path you give. Unlike `new`, these paths are taken as given because the commands operate on artifacts you name explicitly; they write where you point them (like `cp` or `tee`), never anywhere derived from untrusted input.
- **What it does NOT do:** no network access, no model calls, no telemetry, no use of credentials or environment beyond what Node needs to run, and no filesystem access beyond reading the inputs you name and writing the artifacts described above.
- **Secrets and credentials:** none in source or output.
- **Permissions required:** filesystem read for the paths you pass to `lint`, `return`, `lock`, `withdraw`, and `requalify`; filesystem write for `new` (in the current working directory), `return`, `lock`, `withdraw`, and `requalify` at the caller-supplied artifact paths.

The methodology *describes* a workflow that uses web retrieval and model-based verification; those are performed by the sibling tools ([prism-verify](https://github.com/mcp-tool-shop-org/prism-verify), [role-os](https://github.com/mcp-tool-shop-org/role-os)), not by this package.

## Supported Versions

| Version | Supported |
|---------|-----------|
| 2.x     | Yes — active security and bugfix support |
| 1.x     | Unsupported — commands still run; regenerate v1 locks |
| < 1.0   | Unsupported |

## Reporting a Vulnerability

**Please do not report security vulnerabilities through public GitHub issues.**

Report vulnerabilities privately using either:
- **GitHub Security Advisories:** <https://github.com/dogfood-lab/study-swarm/security/advisories/new>
- **Email:** `64996768+mcp-tool-shop@users.noreply.github.com`

Include a clear description of the issue, steps to reproduce (or a minimal proof-of-concept dispatch/JSON input), affected version, and potential impact.

### Response & Disclosure SLAs

- **Acknowledgement:** within **48 hours**
- **Initial assessment / triage:** within **7 days**
- **Target fix or mitigation:** within **30 days** for confirmed vulnerabilities
- **Coordinated disclosure:** up to **90 days** from initial report, or earlier by mutual agreement once a fix is released

For non-security bugs, methodology errors, or citation issues, open a regular issue at <https://github.com/dogfood-lab/study-swarm/issues>.
