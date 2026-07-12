# Publishing @rahulchoudhary05/durabolt to npm

This package is fully configured for publishing. Follow these steps.

## 0. Prerequisites

- npm account: **rahulchoudhary21** (https://www.npmjs.com/~rahulchoudhary21)
- npm organization: **rahulchoudhary05** (the package is scoped as `@rahulchoudhary05/durabolt`)
- GitHub repo: https://github.com/RahulChoudhary05/durabolt

## 1. One-time local setup

```bash
cd D:\VS Code\Working Codes\npm
npm install          # install dev dependencies
npm run build        # produces dist/ (ESM + CJS + .d.ts)
npm test             # all tests must pass
```

Log in to npm with your account:

```bash
npm login
```

You'll be prompted for your npm credentials (username: rahulchoudhary21).

## 2. Publish manually (simplest first release)

Since the package is scoped (`@rahulchoudhary05/durabolt`) under your
organization, publishing is free — npm charges only for private scoped
packages, and public scoped packages are free.

```bash
# Dry run first — inspect exactly what will be uploaded:
npm publish --dry-run --access public

# Then publish for real:
npm publish --access public
```

`prepublishOnly` automatically cleans, rebuilds, and runs the tests before the
upload, so a broken build can never be published.

## 3. Publish automatically via GitHub Actions (recommended going forward)

1. Push this repo to GitHub:
   ```bash
   git remote add origin https://github.com/RahulChoudhary05/durabolt.git
   git branch -M main
   git push -u origin main
   ```

2. Create an **npm automation token** at
   https://www.npmjs.com/settings/rahulchoudhary21/tokens (type: *Automation*).

3. In the GitHub repo go to:
   **Settings -> Secrets and variables -> Actions -> New repository secret**
   - Name: `NPM_TOKEN`
   - Secret: paste the token from step 2.

4. Release by bumping the version and pushing a tag:
   ```bash
   npm version patch     # or: minor / major  -> commits and creates a git tag
   git push --follow-tags
   ```

The `Release` workflow builds, tests, and runs `npm publish --provenance --access public`,
which attaches a verifiable build-provenance badge to your package on npmjs.com.

## 4. After publishing

- Check the package page: `https://www.npmjs.com/package/@rahulchoudhary05/durabolt`
- Install it in a scratch project to smoke-test:
  ```bash
  npm install @rahulchoudhary05/durabolt
  node -e "import('@rahulchoudhary05/durabolt').then(m=>console.log(Object.keys(m)))"
  ```
- Tag a GitHub Release with the changelog notes.

## Versioning

Follow semver. While the API may still change, keep the major at `0` (`0.x.y`).
Cut `1.0.0` once the API is stable and you're committing to it.
