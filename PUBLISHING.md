# Publishing @sh4de/dsh-mcp-hub

Short guide for maintainers. The package lives on npm as [`@sh4de/dsh-mcp-hub`](https://www.npmjs.com/package/@sh4de/dsh-mcp-hub); the source repository is [github.com/gomisc/dsh-mcp-hub](https://github.com/gomisc/dsh-mcp-hub).

## Release process

1. Make sure everything is green: `npm ci`, `npm test`, and `npm pack --dry-run` (inspect the file list).
2. Update `version` in `package.json` (semver) and commit.
3. Create and push the repository/tag:

   ```sh
   git tag vX.Y.Z
   git push origin main --tags
   ```

4. The `publish.yml` workflow (triggered by `v*` tags) runs `npm ci`, `npm test`, and `npm stage publish`. This creates a **staged** release on npm — the package version is NOT live yet. No npm token is used; authentication is via GitHub OIDC (trusted publishing).
5. Approve the staged version: on npmjs.com open the package → **Staged Packages** → **Approve** (2FA is required). Or from a CLI with npm rights: `npm stage approve <stage-id>`.
6. After approval the version is published to the public registry. Verify: `npm view @sh4de/dsh-mcp-hub version`.

## First publication (new package)

If the package does not exist on npm yet and npm does not let you configure a Trusted Publisher before the first release, do one manual publish first:

```sh
npm login --registry=https://registry.npmjs.org
npm publish --access public --registry=https://registry.npmjs.org
```

Then configure the trusted publisher and use the workflow for later releases. Never commit npm tokens or `.npmrc`.

## Trusted publisher setup (one-time)

On npmjs.com → package `@sh4de/dsh-mcp-hub` → **Settings** → **Trusted Publisher** → **GitHub Actions**:

- Organization or user: `gomisc`
- Repository: `dsh-mcp-hub`
- Workflow: `publish.yml`
- Allowed actions: only the staged-publish step (`npm stage publish`); a plain `npm publish` from this workflow must not be possible.

After the first successful trusted publish, additionally enable **"Require 2FA and disallow tokens"** on the package settings so manual token-based publishes are impossible.

## Notes

- Keep `package-lock.json` committed so CI installs are reproducible (`npm ci`); the lock file is committed to git but excluded from the npm tarball (not listed in `package.json` `files`).
- `npm stage publish` is used instead of `npm publish`: staged publishing lets a human review and approve each release on npmjs.com with 2FA before it goes live. The workflow never receives an npm token (`permissions: id-token: write` only grants OIDC).
- The package is scoped (`@sh4de/dsh-mcp-hub`), so `publishConfig.access` is `public`; do not publish it as private.
- The local npm registry may be configured to a mirror (`registry.npmmirror.com`). Publishing and `npm whoami` must explicitly use `https://registry.npmjs.org`.
- Do not commit `.npmrc` (it may contain tokens); it is gitignored.
- Local sanity check before tagging: `npm pack --dry-run` shows what would be packed.
