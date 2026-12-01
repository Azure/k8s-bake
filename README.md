# Kubernetes bake action

Use this action to bake manifest files to be used for deployments using helm, kustomize or kompose.

Sets output variable 'manifestsBundle' which contains the location of the manifest bundles created by bake action.

## Example

#### Bake using helm

```yaml
- uses: azure/k8s-bake@v4
   with:
      renderEngine: 'helm'
      helmChart: './aks-helloworld/'
      arguments: |
          --ca-file
          ./ca-file/
      overrideFiles: './aks-helloworld/values-override.yaml'
      overrides: |
          replicas:2
      helm-version: '^3.0.0' # Use 'latest' to get the latest stable release (may include breaking changes across major versions)
      silent: 'false'
```

#### Helm Version Selection

The `helm-version` input supports semver-compatible version ranges. This is useful for ensuring compatibility while allowing automatic updates within a major version.

**Examples:**

- `^3.0.0` - Use the latest helm v3.x.x release (default). This avoids breaking changes that may occur with helm v4.
- `~3.12.0` - Use the latest helm v3.12.x patch release
- `v3.12.1` - Use an exact version
- `latest` - Use the latest stable release (may include breaking changes across major versions)

#### Bake using Kompose

```yaml
- uses: azure/k8s-bake@v4
  with:
     renderEngine: 'kompose'
     dockerComposeFile: './docker-compose.yml'
     kompose-version: 'latest'
```

#### Bake using Kubernetes Kustomize

```yaml
- uses: azure/k8s-bake@v4
  with:
     renderEngine: 'kustomize'
     kustomizationPath: './kustomizeexample/'
     arguments: |
        --ca-file
        ./ca-file/
     kubectl-version: 'latest'
```

Refer to the [action metadata file](https://github.com/Azure/k8s-bake/blob/main/action.yml) for details about all the inputs.

## Output location

The baked manifest is written to a `.k8s-bake` directory inside `GITHUB_WORKSPACE`, and its full path is exposed as the `manifestsBundle` output. The manifest is removed at the end of the job, along with the directory if nothing else is in it.

Always consume the result through the output variable rather than hardcoding a path:

```yaml
manifests: ${{ steps.bake.outputs.manifestsBundle }}
```

If your workflow checks for an unmodified checkout part way through the job, add the directory to your `.gitignore`:

```gitignore
.k8s-bake/
```

> **Note.** Earlier versions wrote to `RUNNER_TEMP`, which sits outside `GITHUB_WORKSPACE`. `k8s-deploy` v7 rejects manifests that resolve outside the workspace, so bake output could no longer be deployed ([#286](https://github.com/Azure/k8s-bake/issues/286)). Workflows that read `manifestsBundle` need no changes.

## End to end workflow for building container images and deploying to a Kubernetes cluster

```yaml
on: [push]

jobs:
   build:
      runs-on: ubuntu-latest
      steps:
         - uses: actions/checkout@v7

         - uses: Azure/docker-login@v2
           with:
              login-server: contoso.azurecr.io
              username: ${{ secrets.REGISTRY_USERNAME }}
              password: ${{ secrets.REGISTRY_PASSWORD }}

         - run: |
              docker build . -t contoso.azurecr.io/k8sdemo:${{ github.sha }}
              docker push contoso.azurecr.io/k8sdemo:${{ github.sha }}

         - uses: Azure/k8s-set-context@v5
           with:
              kubeconfig: ${{ secrets.KUBE_CONFIG }}

         - uses: Azure/k8s-create-secret@v6
           with:
              container-registry-url: contoso.azurecr.io
              container-registry-username: ${{ secrets.REGISTRY_USERNAME }}
              container-registry-password: ${{ secrets.REGISTRY_PASSWORD }}
              secret-name: demo-k8s-secret

         - uses: azure/k8s-bake@v4
           with:
              renderEngine: 'helm'
              helmChart: './aks-helloworld/'
              overrideFiles: './aks-helloworld/values-override.yaml'
              overrides: |
                 replicas:2
              helm-version: 'latest'
           id: bake

         - uses: Azure/k8s-deploy@v7
           with:
              manifests: ${{ steps.bake.outputs.manifestsBundle }}
              images: |
                 demo.azurecr.io/k8sdemo:${{ github.sha }}
              imagepullsecrets: |
                 demo-k8s-secret
```

# Development

This repository uses a **7-day dependency freshness ("bake") period**, giving
the ecosystem time to catch broken or malicious releases:

- **Dependabot** sets `cooldown.default-days: 7` for both npm and GitHub Actions
  version updates, including major updates. It checks on the 1st and 15th of
  each month, groups minor/patch updates, and raises major updates individually.
  Dependabot security updates do not honor this cooldown and need explicit
  maintainer review before adoption.
- **npm** reads `min-release-age=7` (days) from `.npmrc` when resolving new
  registry versions. Use a current Node 24 release and npm >= 11.10.0.
  `package.json` declares this npm requirement through `devEngines`, which
  supported npm clients check before installs and npm scripts. Older clients
  that do not support `devEngines` must not be used; they may ignore the policy.
  CI selects Node 24 and uses `npm ci` to install the reviewed lockfile.

The npm age setting is a resolution filter, not an independent age audit of
every entry already pinned in `package-lock.json`. Review dependency changes
before merging, including transitive dependencies and security updates.

For an urgent security fix inside the seven-day window, obtain maintainer
approval and follow any registry's exception process. A local npm override
does not bypass a registry-enforced quarantine.

## Registry-independent lockfile

`.npmrc` also sets `omit-lockfile-registry-resolved=true`, so registry packages
are locked by version and integrity without recording registry-specific
`resolved` URLs. Contributors continue to use their configured registry; no
corporate feed or public registry override is committed here.

To refresh an otherwise up-to-date lockfile without installing packages:

```sh
npm install --package-lock-only
```

Check that the diff removes only registry `resolved` URLs and retains existing
versions and integrity hashes. Some registry proxies omit SHA-512 metadata and
provide only SHA-1. Existing SHA-512 entries survive this refresh, but newly
added or updated versions can receive SHA-1-only integrity entries. Review
these changes; omitting URLs does not restore missing hashes. Do not delete
the lockfile or remove integrity fields to resolve registry differences.

# Contributing

This project welcomes contributions and suggestions. Most contributions require you to agree to a
Contributor License Agreement (CLA) declaring that you have the right to, and actually do, grant us
the rights to use your contribution. For details, visit https://cla.opensource.microsoft.com.

When you submit a pull request, a CLA bot will automatically determine whether you need to provide
a CLA and decorate the PR appropriately (e.g., status check, comment). Simply follow the instructions
provided by the bot. You will only need to do this once across all repos using our CLA.

This project has adopted the [Microsoft Open Source Code of Conduct](https://opensource.microsoft.com/codeofconduct/).
For more information see the [Code of Conduct FAQ](https://opensource.microsoft.com/codeofconduct/faq/) or
contact [opencode@microsoft.com](mailto:opencode@microsoft.com) with any additional questions or comments.

## Support

k8s-bake is an open source project that is [**not** covered by the Microsoft Azure support policy](https://support.microsoft.com/en-us/help/2941892/support-for-linux-and-open-source-technology-in-azure). [Please search open issues here](https://github.com/Azure/k8s-bake/issues), and if your issue isn't already represented please [open a new one](https://github.com/Azure/k8s-bake/issues/new/choose). The project maintainers will respond to the best of their abilities.
