# Security Policy

## Supported Versions

Security fixes are applied to the `main` branch.

| Version | Supported |
| --- | --- |
| `main` (pre-release) | Yes |

## Reporting a Vulnerability

Please **do not** report security vulnerabilities through public GitHub issues.

Instead, report them privately using GitHub Security Advisories:

- https://github.com/OverlapLabs/Veon/security/advisories/new

Please include:
- A clear description of the issue and affected component (`veon-server`, `veon-bridge`, `veon-daemon`, `veon-protocol`, or `apps/desktop`).
- Steps to reproduce or a minimal proof of concept.
- Potential impact and any suggested mitigation.

We will acknowledge reports as promptly as possible and coordinate disclosure once a fix is verified.

## Security Scope & Deployment Notes

- **Local-first privacy**: Source code and raw private chats stay on the local machine; group agent turns are designed to run strictly read-only, and outbound context drafts / replies pass through local secret scrubbing.
- **Development auth mode (`VEON_AUTH_MODE=dev`)**: Built-in dev login accepts self-asserted handles for trusted local or private testing only. Do **not** expose `VEON_AUTH_MODE=dev` to the public internet or untrusted networks.
- **Local desktop IPC**: `~/.veon/desktop-ipc.json` contains short-lived local loopback credentials used between `veon-desktop` and `veon-daemon mcp`. Never commit or share this file.
