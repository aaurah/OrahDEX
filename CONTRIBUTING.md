# Contributing to OrahDEX

Thank you for helping improve OrahDEX. Review the [README](README.md), [security policy](SECURITY.md) and [license](LICENSE) before contributing.

## Changes and review

1. Search existing issues and pull requests. Report ordinary bugs with reproduction steps, expected behavior and sanitized logs.
2. Branch from `Main` and keep changes focused. Preserve user funds, existing security controls and backward compatibility where appropriate.
3. Install the workspace with Node.js 24 and pnpm 10.26.1 using the frozen lockfile. Follow local development instructions in the README.
4. Use isolated test databases, test wallets and mock providers. Never test financial writes with real customer funds or production credentials.
5. Run relevant typechecks, dependency tests, capability tests and package tests. Test failure cases, authorization, precision and recovery for financial changes.
6. Open a pull request to `Main` describing scope, tests run, limitations and rollback considerations. Include screenshots for UI changes when useful.
7. Do not bypass failing checks or production deployment gates. Maintainers must separately verify settlement safety before enabling a financial capability.

## Code and documentation

- Prefer exact integer/decimal arithmetic for money; avoid floating-point conversion of monetary values.
- Fail closed on unknown funding, permissions, liquidity or chain state.
- Keep API, UI and documented feature availability consistent.
- Describe measured behavior rather than unverified marketing claims.
- Preserve copyright and third-party notices; contribute only material you are authorized to submit under its applicable terms.
- Do not commit secrets, seed phrases, real user data, database backups, or generated build artifacts containing secrets.

## Security and conduct

Report vulnerabilities privately as described in [SECURITY.md](SECURITY.md), not in public issues. Follow the [code of conduct](CODE_OF_CONDUCT.md).

Contributions intended for inclusion in the MIT-licensed project should be compatible with the project's [LICENSE](LICENSE). Disclose third-party material and its license in the pull request.
