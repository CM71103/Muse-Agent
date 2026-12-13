# Code signing

Unsigned Windows installers make SmartScreen show "Windows protected your PC" to every new user. Muse's build signs the installer and the portable exe with [Azure Trusted Signing](https://learn.microsoft.com/azure/trusted-signing/) when the values below are set, and builds unsigned when none are.

## One-time setup in Azure

1. Create an Azure account and a **Trusted Signing account** (Basic plan, about US$10 a month).
2. Complete **identity validation** for an individual or an organization. Microsoft checks it before issuing a certificate; it can take a few days.
3. Create a **certificate profile** of type *Public Trust*.
4. Create an **app registration** (service principal) and give it the role **Trusted Signing Certificate Profile Signer** on the signing account. Create a client secret for it.

## Values the build reads

Set all seven as environment variables in the shell that runs `npm run dist` or `npm run release`. Never put them in `config.toml`, `package.json` or a commit.

| Variable | Where it comes from |
| --- | --- |
| `MUSE_SIGN_ENDPOINT` | The signing account's endpoint, for example `https://eus.codesigning.azure.net` |
| `MUSE_SIGN_ACCOUNT` | The Trusted Signing account name |
| `MUSE_SIGN_PROFILE` | The certificate profile name |
| `MUSE_SIGN_PUBLISHER` | The publisher name on the certificate, exactly as Azure shows it |
| `AZURE_TENANT_ID` | The app registration's tenant ID |
| `AZURE_CLIENT_ID` | The app registration's client ID |
| `AZURE_CLIENT_SECRET` | The client secret |

With all seven set, the build prints `Signing with Azure Trusted Signing as <publisher>`. With none, it prints `Unsigned build`. With only some, it stops and names the missing ones, so a release meant to be signed never ships unsigned by accident.

## Updates after signing

Keep `MUSE_SIGN_PUBLISHER` identical between releases. The in-app updater can compare the publisher of a signed update with the installed one, and a changed name would make it refuse the update. Copies installed from unsigned releases have no publisher to compare, so they update to the first signed release as before.

SmartScreen reputation builds per certificate over the first downloads, so the warning can still appear for a short time after the first signed release.
