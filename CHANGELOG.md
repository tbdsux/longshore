# Changelog

All packages share one version number, so one entry covers `longshore` on npm, `longshore-py` on PyPI, `longshore-rs` on
crates.io and the Go module. Versions follow [Semantic Versioning](https://semver.org). Before 1.0, a minor version such as
0.2.0 can have breaking changes, and its entry says what to change.

## 0.1.0 - 2026-12-30

The first release.

- **Servers** for TypeScript (Node 22), Python 3.11, Go 1.26 and Rust 1.94, or later. They behave the same, so requests for one
  upload can reach servers in different languages.
- **Browser client** with hooks for React, Vue, Svelte and Solid. Uploads can be paused, resumed and cancelled, and continue
  after a dropped connection, a page refresh or a server deploy.
- **Types from server to client.** A TypeScript client infers them from the server. For Python, Go and Rust servers,
  `npx longshore generate` creates them.
- **Storage:** S3 and compatible services, Google Cloud Storage, Azure Blob Storage, Dropbox and disk.
- **Upload progress** in Postgres, MySQL 8, SQLite, MongoDB, Redis or Valkey.
- **Checks on every route:** who may upload, size, file type and typed input. The file type is also detected from the first
  bytes.
- **Hooks:** `onStart`, `onStored` and `onFailed`. The client gets a result only after `onStored` has run.
- **Cleanup** that finishes uploads whose bytes all arrived and expires abandoned ones.
- **Protocol:** [tus 1.0](https://tus.io/protocols/resumable-upload) plus a finish request, described in
  [`spec/protocol.md`](spec/protocol.md).
