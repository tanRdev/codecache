# Changelog

All notable changes to Cache will be documented in this file.

The project follows [Semantic Versioning](https://semver.org/) after `1.0.0`.

## [Unreleased]

### Added

- Zero-configuration local CLI database initialization
- Publishable `@tanrdev/cache` CLI workspace
- Responsive local web application shell
- Dedicated marketing-deployment route boundary

### Changed

- Consolidated product and command naming around **Cache**
- Reworked the public site around the local-first product workflow
- Made CLI configuration writes atomic and owner-readable only

### Fixed

- Local profiles no longer require web-server authentication secrets
- Local profiles seed their database owner before writing snippets
- `cache storage validate` no longer mutates profile settings
- The `cache rm` alias receives the same interactive confirmation as the long
  delete command
- Marketing deployments no longer expose setup, sign-in, or application APIs

## [0.2.1]

### Fixed

- Re-running local initialization preserves the existing library, profile, and owner.
- Concurrent profile initialization and settings updates no longer overwrite each other.
- Snippet, tag, and search-index writes remain consistent when database operations fail.
- Committed attachment deletion is retried safely after interruption.
