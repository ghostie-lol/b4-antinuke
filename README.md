# B4 AntiNuke

A Discord.js 14 antinuke bot that can protect multiple Discord servers from one bot installation. Each server has independent settings.

## Features

- Monitors channel and role deletions, bans, kicks, and bot additions through Discord audit logs
- Tracks repeated suspicious actions independently per server and attempts a timeout when configured thresholds are reached
- Per-server security log channel, trusted administrators, optional channel-cleanup role, and configurable raid jail role
- Confirmed repeated audit-log offenders are quarantined with the configured jail role; `/unjail` lets administrators release reviewed members
- Interaction context (user, command/component, and channel) is logged during an active raid response, but interactions alone never trigger punishment
- Global slash commands available in every server the bot joins
- App/Activity lockdown on startup and when the bot joins a server
- Server template preview and channel-layout application without copying role definitions
- Category organization and confirmed channel cleanup

## Setup

1. Create a Discord application and bot in the Discord Developer Portal.
2. Enable **Server Members Intent** under Bot → Privileged Gateway Intents. The bot needs it to detect member joins/leaves and fetch members for moderation.
3. Invite the bot with the OAuth2 URL format below.
4. Set `DISCORD_TOKEN` and `CLIENT_ID` in Railway or your hosting provider.
5. Install dependencies and start with `npm install` and `npm start`.

No `GUILD_ID` is required. Slash commands are registered globally. Global command changes can take some time to appear in every server.

## Configure each server

A server administrator runs `/antinuke-setup` in each server. You can set:

- `log_channel`: where security alerts are sent
- `cleanup_role`: optional role that can use `/deletechannels` alongside administrators
- `trusted_admins`: comma-separated Discord user IDs excluded from antinuke strikes

Only options supplied are changed. Run `/antinuke-setup` without options to view the current server settings. Run `/antinuke-status` to check whether a security log is configured.

The bot does not use a shared log channel, jail role, or trusted-user list across servers.

### Configure the jail role

Create a role such as `B4 Jail`, then configure it with `/antinuke-setup jail_role:@B4 Jail`. Set the role's channel permissions so jailed members cannot view or send messages in normal channels, and optionally allow access to a dedicated appeal channel. Keep the jail role below the bot's highest role. The bot needs **Manage Roles**. After reviewing an incident, an administrator can run `/unjail member:@user` to remove the jail role.

A user is only auto-jailed after repeated suspicious actions have been attributed to that same user through recent audit-log entries. During an active raid response, the bot records interaction user, command/component, and channel as supporting context. It does not treat an interaction by itself as proof of an attack.

## Persistent settings on Railway

Settings are stored in `DATA_DIR/guild-config.json`. Railway's normal container filesystem is not guaranteed to survive redeploys. To keep server settings persistent:

1. Add a Railway Volume to the bot service and mount it at `/data`.
2. Set `DATA_DIR=/data` in the service variables.
3. Redeploy the service.

For local use, the default is `./data`.

## Gateway intents

The bot requests only:

- `Guilds`
- `GuildMembers` (privileged; enable Server Members Intent in the Developer Portal)
- `GuildModeration`

Message Content intent is not used or required.

## Bot permissions

The invite link below requests View Audit Log, Manage Channels, Manage Roles, View Channels, Send Messages, Embed Links, and Moderate Members. These permissions support audit-log monitoring, app/Activity channel permission lockdown, channel-template actions, alert messages, and member timeouts.

```text
https://discord.com/oauth2/authorize?client_id=YOUR_CLIENT_ID&permissions=1099780082832&scope=bot%20applications.commands
```

Keep the bot's highest role below the server owner and above members it may need to moderate. Role hierarchy still applies even when the bot has the Manage Roles or Moderate Members permission.

## Existing single-server settings

For migration only, `GUILD_ID`, `LOG_CHANNEL_ID`, and `TRUSTED_ADMIN_IDS` can be temporarily set. On startup they are imported only into the explicitly named `GUILD_ID`. They are not used as defaults for other servers. Remove those variables after checking `/antinuke-setup`.

## Safety notes

- The bot cannot protect a server from its owner or guarantee prevention of every raid or exploit.
- Audit-log entries can arrive late, so some actions may be detected after they happen.
- `/deletechannels` requires Administrator or the configured cleanup role, bot Manage Channels permission, a configured security log channel, and the exact confirmation phrase `DELETE CHANNELS`. The configured security log channel is excluded.
- Test configuration and permissions in a private test server before relying on the bot in a production community.
- Never commit your bot token.
