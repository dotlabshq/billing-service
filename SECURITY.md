# Security policy

Please report security issues privately through GitHub's
[Report a vulnerability](https://github.com/dotlabshq/billing-service/security/advisories/new) on this
repository, or by email to **security@dotlabs.dev** (English or Turkish). Do not open a public issue.

- We acknowledge within 5 business days and send a first assessment within 15.
- We coordinate disclosure: by default 90 days, or when a fix is released if sooner.
- Good-faith research within this policy is welcome. Please do not degrade a running service, access
  other people's data beyond what is needed to show the issue, or use social engineering.
- Scope: this code, the `ghcr.io/dotlabshq/billing-service` image and the `@baseworks/billing` npm
  package. For someone else's deployment, report issues in the code, not in that deployment.
- There is no bug bounty; we credit reporters in the release notes if they wish.

## Supported versions

billing-service and `@baseworks/billing` share one `CHANGELOG.md`; a release that does not change the client leaves its version as it is.

| Version | Supported |
|---|---|
| the latest release (service 1.7.x, `@baseworks/billing` 1.6.x) | yes: fixes ship as a new patch release |
| older releases | no: upgrade to the latest |

Releases since `@baseworks/billing` moved to trusted publishing carry npm provenance; check it with
`npm audit signatures`.
