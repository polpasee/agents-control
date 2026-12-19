# Security policy

## Reporting a problem

Use the repository’s **Security → Report a vulnerability** option if available.
If private reporting is unavailable, ask the maintainer for a private contact channel without posting details.
Include the affected commit, platform, observed impact and a minimal reproduction using fabricated data.
Keep real board exports, credentials, logs, network addresses and screenshots out of public issues and pull requests.

## Trust boundaries

- Run the board under a dedicated account on a trusted machine. The loopback HTTP service grants full access to local processes. Never put a public tunnel or reverse proxy in front of that listener.
- The default mode supports manual cards. It leaves the Runner, scheduler, CLI quota probes and GitHub polling off. Existing scheduled jobs can resume when the Runner is enabled again.
- Enabling the Runner starts unattended programs with approvals bypassed. They can read files and credentials available to the OS account, change repositories, run configured commands and push or merge changes. A Git worktree provides no privilege isolation. Use a disposable environment, restricted credentials and trusted tasks, repositories and dependencies.
- Agent processes receive selected environment variables. Their home directory, CLI sign-ins, SSH agent, copied environment files and repository scripts may still give them access to other systems. Use separate credentials with limited permissions.
- Disk cleanup requires a separate opt-in. It can remove Docker volumes and caches outside the board and its registered repositories. Leave it off on shared hosts. Back up valuable data first.
- Enable phone access only on a trusted private network using a certificate the device trusts. A read session includes tasks, settings and agent logs, which can contain secrets. A write session can change settings and operate an enabled Runner. Anyone with an unused pairing link can redeem it.
- Pairing links expire after five minutes. Each link works once. Sessions expire after twelve hours or on restart. Bearer tokens persist until rotated. Use **Setting → Scheduler → Revoke access** on the local board to disconnect phones, invalidate pending links and replace both tokens.
- On suspected exposure, stop sharing the service, revoke access, rotate any affected third-party credentials and review recent runs and repository changes. Revocation cannot undo prior actions or stop an already running agent.

## Storage and publication

Protect the SQLite database, backups, agent logs, worktrees and TLS private key with OS permissions. Store backups and keys outside the checkout. Only put files intended for authenticated clients under `public/`.
The privacy checks described in [README](README.md#privacy-checks-for-contributors) supplement manual review. Git hooks cannot prevent every disclosure. Review history, PR text, attachments and workflow logs before changing repository visibility.
