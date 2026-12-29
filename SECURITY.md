# Security policy

## Report a vulnerability

Please don't open a public issue. [Report it privately on GitHub](https://github.com/tbdsux/longshore/security/advisories/new)
instead, with:

- the package and version, such as `longshore-py` 0.1.0
- the store and the database you use
- the steps or requests that show the problem, and what an attacker gains

If that page doesn't work for you, open an issue that only asks for a private contact, without any details.

All four servers implement one protocol, so a problem in one is often in the others too. You only need to show it in one.

## Supported versions

Fixes go into the latest release of each package. Older versions don't get them.

## What counts as a vulnerability

Anything that breaks a promise the servers make, for example:

- continuing, finishing or cancelling an upload that belongs to another owner
- getting past `authorize`, the size limit, the allowed types or the input schema of a route
- writing outside the directory of the disk store, or to an object of another upload
- using a visitor's cookies from another site that your CORS settings don't allow
- storage or database errors, bucket names or object keys in an answer to the client
- a request that crashes a server, or that keeps an upload slot while it hardly sends anything

## What doesn't

These work as documented, and your app has to handle them:

- **The content of a file.** Longshore detects the type from the first bytes and doesn't scan for malware. Text formats such as
  CSV and SVG have no signature, so only their declared type is checked. See
  [File types](https://longshore.tbdh.dev/guides/routes/#file-types) for how to serve uploads safely.
- **Public routes.** Anyone can upload to them, and anyone who knows an upload's ID can continue or cancel it.
- **Route limits.** The name, size limit and types of every route are
  [open to everyone](https://longshore.tbdh.dev/guides/authorization/#what-anyone-can-see).
- **Access lost during an upload.** If every byte had already arrived, cleanup still finishes the upload and runs `onStored`.
