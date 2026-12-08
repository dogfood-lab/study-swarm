# Contributing to study-swarm

Thank you for contributing to `study-swarm`!

## Prerequisites

- **Node.js** `>= 18` (CI runs Node `22`)
- **npm** (for installing dev dependencies such as `fast-check`)

## Local Development & Verification

```bash
npm ci
npm test
npm audit --audit-level=high
```

If you edit documentation under `site/`:

```bash
cd site
npm ci
npm run build
```

Before opening a pull request, verify that the packed npm tarball runs cleanly from its shipped files only (`npm pack`, extract to a temporary directory, and run `study-swarm version`, `study-swarm protocol`, `study-swarm lint`, and `study-swarm lock --verify`).

## Pull Request Guidelines

- Keep `bin/study-swarm.mjs` zero-runtime-dependency, offline, and free of network or model calls.
- Add unit tests and property-based tests (using `fast-check` under `tests/`) for any new parser, validator, canonicalizer, or CLI behavior.
- Never commit secrets, credentials, tokens, or user-specific local paths.
- Follow the [Security Policy](SECURITY.md) for reporting vulnerabilities privately.

## License

By contributing, you agree that your contributions will be licensed under the [MIT License](LICENSE).
