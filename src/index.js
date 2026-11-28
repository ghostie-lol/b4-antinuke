require("dotenv").config();
const fs = require("node:fs/promises");
const path = require("node:path");
const {
  Client, GatewayIntentBits, AuditLogEvent, REST, Routes,
  SlashCommandBuilder, PermissionFlagsBits, ChannelType,
  EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle
} = require("discord.js");

const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers, GatewayIntentBits.GuildModeration]
});
const DATA_DIR = process.env.DATA_DIR || path.join(process.cwd(), "data");
const GUILD_CONFIG_PATH = path.join(DATA_DIR, "guild-config.json");
let guildConfigs = {};

async function loadGuildConfigs() {
  await fs.mkdir(DATA_DIR, { recursive: true });
  try {
    guildConfigs = JSON.parse(await fs.readFile(GUILD_CONFIG_PATH, "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    guildConfigs = {};
  }
  // Import old single-server settings only into the explicitly named legacy guild.
  const legacyGuildId = process.env.GUILD_ID;
  if (legacyGuildId && (process.env.LOG_CHANNEL_ID || process.env.TRUSTED_ADMIN_IDS)) {
    const current = guildConfigs[legacyGuildId] || {};
    guildConfigs[legacyGuildId] = {
      logChannelId: current.logChannelId || process.env.LOG_CHANNEL_ID || null,
      cleanupRoleId: current.cleanupRoleId || null,
      trustedAdminIds: current.trustedAdminIds || (process.env.TRUSTED_ADMIN_IDS || "").split(",").map(x => x.trim()).filter(Boolean)
    };
    await saveGuildConfigs();
    console.log("Imported legacy settings for guild " + legacyGuildId + ". Remove old single-server variables after checking /antinuke-setup.");
  }
}

async function saveGuildConfigs() {
  await fs.mkdir(DATA_DIR, { recursive: true });
  const temporaryPath = GUILD_CONFIG_PATH + ".tmp";
  await fs.writeFile(temporaryPath, JSON.stringify(guildConfigs, null, 2), "utf8");
  await fs.rename(temporaryPath, GUILD_CONFIG_PATH);
}

function getGuildConfig(guildId) {
  const stored = guildConfigs[guildId] || {};
  return {
    logChannelId: stored.logChannelId || null,
    cleanupRoleId: stored.cleanupRoleId || null,
    jailRoleId: stored.jailRoleId || null,
    leaveLogChannelId: stored.leaveLogChannelId || null,
    trustedAdminIds: Array.isArray(stored.trustedAdminIds) ? stored.trustedAdminIds : []
  };
}

async function updateGuildConfig(guildId, patch) {
  guildConfigs[guildId] = { ...getGuildConfig(guildId), ...patch };
  await saveGuildConfigs();
  return getGuildConfig(guildId);
}
const strikes = new Map();
const raidOffenders = new Map();
const WINDOW_MS = 12_000;
const LIMIT = 3;

async function log(guild, message) {
  const channelId = getGuildConfig(guild.id).logChannelId;
  if (!channelId) return false;
  const channel = await guild.channels.fetch(channelId).catch(() => null);
  const botMember = guild.members.me;
  if (!channel?.isTextBased() || !botMember || !channel.permissionsFor(botMember)?.has(PermissionFlagsBits.SendMessages)) {
    console.warn("[B4 Antinuke] Cannot send security log in guild " + guild.id + ". Check the configured channel and Send Messages permission.");
    return false;
  }
  try {
    await channel.send({ content: message, allowedMentions: { parse: [] } });
    return true;
  } catch (error) {
    console.error("[B4 Antinuke] Security log send failed in guild " + guild.id + ":", error);
    return false;
  }
}
function trustedUser(guild, id) {
  return id === guild.ownerId || getGuildConfig(guild.id).trustedAdminIds.includes(id);
}
async function findExecutor(guild, action, targetId) {
  try {
    const logs = await guild.fetchAuditLogs({ type: action, limit: 5 });
    const entry = logs.entries.find(e =>
      e.target?.id === targetId && Date.now() - e.createdTimestamp < 8_000
    );
    return entry?.executor || null;
  } catch (error) {
    console.warn("[B4 Antinuke] Could not read audit logs in guild " + guild.id + ". Check View Audit Log permission.", error);
    return null;
  }
}
async function flag(guild, user, reason) {
  if (!user || user.bot || trustedUser(guild, user.id)) return;
  const key = `${guild.id}:${user.id}`;
  const now = Date.now();
  const recent = (strikes.get(key) || []).filter(t => now - t < WINDOW_MS);
  recent.push(now);
  strikes.set(key, recent);
  await log(guild, `⚠️ **Antinuke alert**\nUser: <@${user.id}> (${user.id})\nAction: ${reason}\nRecent suspicious actions: ${recent.length}`);
  if (recent.length >= LIMIT) {
    const offenders = raidOffenders.get(guild.id) || new Set();
    offenders.add(user.id);
    raidOffenders.set(guild.id, offenders);
    const member = await guild.members.fetch(user.id).catch(() => null);
    const jailRoleId = getGuildConfig(guild.id).jailRoleId;
    const jailRole = jailRoleId ? await guild.roles.fetch(jailRoleId).catch(() => null) : null;
    if (jailRole && member?.manageable && guild.members.me?.permissions.has(PermissionFlagsBits.ManageRoles)) {
      try {
        await member.roles.add(jailRole, "B4 Antinuke: confirmed repeated suspicious audit-log actions");
        await log(guild, "🚨 **Raid quarantine:** <@" + user.id + "> was placed in the configured jail role after " + recent.length + " confirmed suspicious actions. Review the audit log before restoring access.");
      } catch (error) {
        console.error("[B4 Antinuke] Jail role assignment failed in guild " + guild.id + ":", error);
        await log(guild, "⚠️ Could not jail <@" + user.id + ">. Check Manage Roles and ensure the jail role is below the bot's highest role.");
      }
    } else if (member?.moderatable && guild.members.me?.permissions.has(PermissionFlagsBits.ModerateMembers)) {
      await member.timeout(10 * 60 * 1000, "B4 Antinuke: repeated suspicious audit-log actions").catch(error => {
        console.error("[B4 Antinuke] Timeout fallback failed in guild " + guild.id + ":", error);
      });
      await log(guild, "🛡️ No usable jail role was configured, so <@" + user.id + "> was timed out for 10 minutes instead.");
    } else {
      await log(guild, "⚠️ Could not quarantine <@" + user.id + ">. Configure a jail role and give the bot Manage Roles, with its role above the jail role and target member.");
    }
  }
}

client.on("channelCreate", async channel => {
  await lockExternalAppsAndActivities(channel.guild, channel).catch(error => console.error("[B4 Antinuke] Channel lockdown failed in guild " + channel.guild.id + ":", error));
});

client.on("channelDelete", async channel => {
  const executor = await findExecutor(channel.guild, AuditLogEvent.ChannelDelete, channel.id);
  await flag(channel.guild, executor, `Deleted channel: ${channel.name}`);
});
client.on("roleDelete", async role => {
  const executor = await findExecutor(role.guild, AuditLogEvent.RoleDelete, role.id);
  await flag(role.guild, executor, `Deleted role: ${role.name}`);
});

client.on("roleUpdate", async (oldRole, newRole) => {
  const gained = newRole.permissions.bitfield & ~oldRole.permissions.bitfield;
  const dangerous = [
    PermissionFlagsBits.Administrator,
    PermissionFlagsBits.ManageGuild,
    PermissionFlagsBits.ManageRoles,
    PermissionFlagsBits.ManageChannels,
    PermissionFlagsBits.BanMembers,
    PermissionFlagsBits.KickMembers,
    PermissionFlagsBits.ManageWebhooks
  ].some(permission => (gained & permission) === permission);
  if (!dangerous) return;
  const executor = await findExecutor(newRole.guild, AuditLogEvent.RoleUpdate, newRole.id);
  await flag(newRole.guild, executor, `Granted dangerous permissions to role: ${newRole.name}`);
});

client.on("channelUpdate", async (oldChannel, newChannel) => {
  if (!oldChannel.permissionOverwrites || !newChannel.permissionOverwrites) return;
  if (oldChannel.permissionOverwrites.cache.equals(newChannel.permissionOverwrites.cache)) return;
  const executor = await findExecutor(newChannel.guild, AuditLogEvent.ChannelOverwriteUpdate, newChannel.id);
  await flag(newChannel.guild, executor, `Changed channel permissions: ${newChannel.name}`);
});

client.on("guildUpdate", async (oldGuild, newGuild) => {
  if (oldGuild.name === newGuild.name && oldGuild.icon === newGuild.icon && oldGuild.vanityURLCode === newGuild.vanityURLCode) return;
  const executor = await findExecutor(newGuild, AuditLogEvent.GuildUpdate, newGuild.id);
  await flag(newGuild, executor, "Changed server settings or identity");
});

client.on("emojiDelete", async emoji => {
  const executor = await findExecutor(emoji.guild, AuditLogEvent.EmojiDelete, emoji.id);
  await flag(emoji.guild, executor, `Deleted emoji: ${emoji.name || emoji.id}`);
});
client.on("guildBanAdd", async ban => {
  const executor = await findExecutor(ban.guild, AuditLogEvent.MemberBanAdd, ban.user.id);
  await flag(ban.guild, executor, `Banned member: ${ban.user.tag}`);
});
client.on("guildMemberRemove", async member => {
  const config = getGuildConfig(member.guild.id);
  if (config.leaveLogChannelId) {
    const channel = await member.guild.channels.fetch(config.leaveLogChannelId).catch(() => null);
    if (channel?.isTextBased()) {
      await channel.send({
        content: `<@${member.id}> bye ho`,
        allowedMentions: { users: [member.id], parse: [] }
      }).catch(error => console.warn("[B4 Antinuke] Leave log failed:", error));
    }
  }
  const executor = await findExecutor(member.guild, AuditLogEvent.MemberKick, member.id);
  if (executor) await flag(member.guild, executor, `Kicked member: ${member.user?.tag || member.id}`);
});
client.on("guildMemberAdd", async member => {
  if (!member.user.bot) return;
  const executor = await findExecutor(member.guild, AuditLogEvent.BotAdd, member.id);
  if (executor) await flag(member.guild, executor, `Added bot: ${member.user.tag}`);
});

function getTemplateCode(input) {
  const value = input.trim();
  const match = value.match(/(?:discord\.new\/|discord\.com\/template\/)([a-zA-Z0-9-]+)/i);
  if (match) return match[1];
  if (/^[a-zA-Z0-9-]{5,100}$/.test(value)) return value;
  return null;
}
function channelType(type) {
  const supported = new Set([
    ChannelType.GuildText, ChannelType.GuildVoice, ChannelType.GuildCategory,
    ChannelType.GuildAnnouncement, ChannelType.GuildStageVoice,
    ChannelType.GuildForum, ChannelType.GuildMedia
  ]);
  return supported.has(type) ? type : null;
}
function previewChannel(channel) {
  const prefix = channel.type === ChannelType.GuildCategory ? "📁" :
    channel.type === ChannelType.GuildVoice || channel.type === ChannelType.GuildStageVoice ? "🔊" :
    channel.type === ChannelType.GuildForum || channel.type === ChannelType.GuildMedia ? "🗂️" : "#";
  return `${prefix} ${channel.name}`;
}
async function templateOverwrites(sourceChannel, sourceGuildId, targetGuild) {
  const overwrites = [];
  for (const overwrite of sourceChannel.permission_overwrites || sourceChannel.permissionOverwrites || []) {
    const id = String(overwrite.id);
    const type = Number(overwrite.type);
    // Role overwrites are intentionally excluded. Only @everyone and existing members can map safely.
    if (type === 0 && id === String(sourceGuildId)) {
      overwrites.push({
        id: targetGuild.id,
        type: 0,
        allow: String(overwrite.allow ?? "0"),
        deny: String(overwrite.deny ?? "0")
      });
    } else if (type === 1 && targetGuild.members.cache.has(id)) {
      overwrites.push({
        id,
        type: 1,
        allow: String(overwrite.allow ?? "0"),
        deny: String(overwrite.deny ?? "0")
      });
    }
  }
  return overwrites;
}
async function lockExternalAppsAndActivities(guild, onlyChannel = null) {
  const me = guild.members.me;
  if (!me?.permissions.has(PermissionFlagsBits.ManageRoles) || !me.permissions.has(PermissionFlagsBits.ManageChannels)) {
    await log(guild, "⚠️ App lockdown could not be applied: the bot needs Manage Roles and Manage Channels to manage channel permission overwrites.");
    return { updated: 0, failed: 1 };
  }

  await guild.roles.fetch().catch(() => {});
  const roleTargets = [...guild.roles.cache.values()]
    .filter(role => role.id !== guild.id && (
      role.permissions.has(PermissionFlagsBits.UseExternalApps) ||
      role.permissions.has(PermissionFlagsBits.UseEmbeddedActivities)
    ))
    .map(role => role.id);

  const channels = onlyChannel
    ? [onlyChannel]
    : [...(await guild.channels.fetch()).values()].filter(Boolean);
  let updated = 0;
  let failed = 0;

  for (const channel of channels) {
    if (!channel?.permissionOverwrites) continue;
    const targets = new Set([
      guild.roles.everyone.id,
      ...roleTargets,
      ...channel.permissionOverwrites.cache.keys()
    ]);

    for (const targetId of targets) {
      try {
        await channel.permissionOverwrites.edit(targetId, {
          UseExternalApps: false,
          UseEmbeddedActivities: false
        }, { reason: "B4 Antinuke: allow server-installed apps only and disable Activities" });
        updated++;
      } catch {
        failed++;
      }
    }
  }

  if (!onlyChannel) {
    await log(guild, `🛡️ App lockdown sweep finished. Updated ${updated} channel permission targets; failed: ${failed}. External app public replies and Activities are denied where the bot could update permissions. Server-installed app commands remain allowed.`);
  }
  return { updated, failed };
}

function organizeCategoryName(currentName) {
  const clean = currentName
    .replace(/^[^\\p{L}\\p{N}]+/u, "")
    .replace(/\s*\\|\s*/g, " ")
    .trim();
  const lower = clean.toLowerCase();
  const rules = [
    [/security|antinuke|protection|guard|safety/, "🛡️"],
    [/log|audit|history|record/, "📋"],
    [/staff|admin|moderator|mod/, "🔨"],
    [/ticket|support|help|report/, "🎫"],
    [/bot|integration|app/, "🤖"],
    [/voice|vc|music/, "🔊"],
    [/welcome|start|verify|verification/, "👋"],
    [/community|general|chat|social/, "💬"],
    [/announcement|news|update/, "📢"],
    [/game|gaming|media|clip/, "🎮"],
    [/command|config|setting|control/, "⚙️"]
  ];
  const emoji = rules.find(([pattern]) => pattern.test(lower))?.[1] || "📁";
  const label = clean.replace(/\s+/g, " ").toUpperCase() || "CATEGORY";
  return `${emoji} | ${label}`.slice(0, 100);
}

async function applyTemplate(guild, templateSource) {
  const templateChannels = templateSource.channels || [];
  const valid = templateChannels
    .filter(c => channelType(c.type) !== null)
    .sort((a, b) => (a.position ?? 0) - (b.position ?? 0));
  const categories = new Map();
  const channelIds = new Map();
  let created = 0;
  let failed = 0;

  async function createOne(source) {
    const type = channelType(source.type);
    const options = {
      name: source.name,
      type,
      reason: "Apply approved Discord server template without copying roles",
      permissionOverwrites: await templateOverwrites(source, templateSource.id, guild)
    };
    const parentId = source.parent_id || source.parentId;
    if (parentId && categories.has(parentId)) options.parent = categories.get(parentId);
    if (source.topic && [ChannelType.GuildText, ChannelType.GuildAnnouncement].includes(type)) options.topic = source.topic;
    if (typeof source.nsfw === "boolean" && [ChannelType.GuildText, ChannelType.GuildAnnouncement, ChannelType.GuildForum, ChannelType.GuildMedia].includes(type)) options.nsfw = source.nsfw;
    const slowmode = source.rate_limit_per_user ?? source.rateLimitPerUser;
    if (Number.isInteger(slowmode) && [ChannelType.GuildText, ChannelType.GuildAnnouncement, ChannelType.GuildForum, ChannelType.GuildMedia].includes(type)) options.rateLimitPerUser = slowmode;
    const archive = source.default_auto_archive_duration ?? source.defaultAutoArchiveDuration;
    if (Number.isInteger(archive)) options.defaultAutoArchiveDuration = archive;
    const bitrate = source.bitrate;
    if (Number.isInteger(bitrate) && [ChannelType.GuildVoice, ChannelType.GuildStageVoice].includes(type)) options.bitrate = bitrate;
    const userLimit = source.user_limit ?? source.userLimit;
    if (Number.isInteger(userLimit) && type === ChannelType.GuildVoice) options.userLimit = userLimit;
    if (source.rtc_region || source.rtcRegion) options.rtcRegion = source.rtc_region || source.rtcRegion;
    if (source.video_quality_mode || source.videoQualityMode) options.videoQualityMode = source.video_quality_mode || source.videoQualityMode;
    if (Number.isInteger(source.rate_limit_per_user) && type === ChannelType.GuildText) options.rateLimitPerUser = source.rate_limit_per_user;
    const createdChannel = await guild.channels.create(options);
    channelIds.set(source.id, createdChannel.id);
    if (type === ChannelType.GuildCategory) categories.set(source.id, createdChannel.id);
    created++;
  }

  for (const source of valid.filter(c => c.type === ChannelType.GuildCategory)) {
    try { await createOne(source); } catch { failed++; }
  }
  for (const source of valid.filter(c => c.type !== ChannelType.GuildCategory)) {
    try { await createOne(source); } catch { failed++; }
  }

  // Restore channel ordering after creation, without touching existing channels.
  try {
    const positions = valid
      .filter(c => channelIds.has(c.id))
      .map(c => ({ channel: channelIds.get(c.id), position: c.position ?? 0 }));
    if (positions.length) await guild.channels.setPositions(positions);
  } catch { /* Position limits or permission issues do not invalidate created channels. */ }

  // Apply supported guild-level settings. Role definitions and role assignments are never copied.
  const settings = {};
  const settingMap = {
    verification_level: "verificationLevel",
    default_message_notifications: "defaultMessageNotifications",
    explicit_content_filter: "explicitContentFilter",
    preferred_locale: "preferredLocale",
    afk_timeout: "afkTimeout",
    description: "description",
    system_channel_flags: "systemChannelFlags"
  };
  for (const [sourceKey, targetKey] of Object.entries(settingMap)) {
    if (templateSource[sourceKey] !== undefined && templateSource[sourceKey] !== null) {
      settings[targetKey] = templateSource[sourceKey];
    }
  }
  const mappedChannels = [
    ["afk_channel_id", "afkChannel"],
    ["system_channel_id", "systemChannel"],
    ["rules_channel_id", "rulesChannel"],
    ["public_updates_channel_id", "publicUpdatesChannel"]
  ];
  for (const [sourceKey, targetKey] of mappedChannels) {
    const mapped = channelIds.get(templateSource[sourceKey]);
    if (mapped) settings[targetKey] = mapped;
  }
  let settingsApplied = false;
  if (Object.keys(settings).length) {
    try { await guild.edit(settings, "Apply approved template settings without copying roles"); settingsApplied = true; }
    catch { settingsApplied = false; }
  }
  return {
    created,
    failed,
    skipped: templateChannels.length - valid.length,
    settingsApplied,
    overwritesCopied: true
  };
}

const commands = [
  new SlashCommandBuilder().setName("antinuke-setup").setDescription("Configure antinuke settings for this server")
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
    .addChannelOption(o => o.setName("log_channel").setDescription("Security alert channel for this server").addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement))
    .addRoleOption(o => o.setName("cleanup_role").setDescription("Optional role allowed to use /deletechannels"))
    .addRoleOption(o => o.setName("jail_role").setDescription("Role assigned to confirmed raiders after repeated suspicious actions"))
    .addStringOption(o => o.setName("trusted_admins").setDescription("Comma-separated Discord user IDs trusted by antinuke")),
  new SlashCommandBuilder().setName("log").setDescription("Configure the member leave log channel")
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
    .addChannelOption(o => o.setName("channel").setDescription("Channel where member departures are posted").setRequired(true).addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)),
  new SlashCommandBuilder().setName("antinuke-status").setDescription("Show antinuke protection status"),
  new SlashCommandBuilder().setName("unjail").setDescription("Release a member from the configured antinuke jail role")
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
    .addUserOption(o => o.setName("member").setDescription("Member to release from jail").setRequired(true)),
  new SlashCommandBuilder().setName("organize").setDescription("Give existing categories clean emoji names without changing their layout"),
  new SlashCommandBuilder().setName("undo-organize").setDescription("Restore category names from the last /organize run").setDefaultMemberPermissions(PermissionFlagsBits.ManageChannels),
  new SlashCommandBuilder().setName("deletechannels").setDescription("Clean up channels except this server’s configured security log")
    .addStringOption(o => o.setName("confirm").setDescription('Type DELETE CHANNELS to confirm').setRequired(true)),
  new SlashCommandBuilder().setName("template").setDescription("Preview and apply a Discord server template channel layout")
    .addStringOption(o => o.setName("link").setDescription("Discord server template link or template code").setRequired(true))
].map(c => c.toJSON());

client.once("ready", async () => {
  console.log(`Ready as ${client.user.tag}`);
  await loadGuildConfigs();

  if (!process.env.CLIENT_ID) throw new Error("CLIENT_ID is required to register slash commands.");
  const rest = new REST({ version: "10" }).setToken(process.env.DISCORD_TOKEN);
  try {
    await rest.put(Routes.applicationCommands(process.env.CLIENT_ID), { body: [] });
    console.log("[B4 Antinuke] Cleared old global slash commands.");
  } catch (error) {
    console.error("[B4 Antinuke] Could not clear old global commands:", error);
  }
  const targetGuildId = "1567869833243000882";
  const targetGuild = await client.guilds.fetch(targetGuildId).catch(error => {
    console.error("[B4 Antinuke] Could not fetch target server " + targetGuildId + ":", error);
    return null;
  });
  if (targetGuild) {
    try {
      await rest.put(Routes.applicationGuildCommands(process.env.CLIENT_ID, targetGuildId), { body: commands });
      console.log("[B4 Antinuke] Registered slash commands in " + targetGuild.name + " (" + targetGuildId + ").");
    } catch (error) {
      console.error("[B4 Antinuke] Could not register slash commands in " + targetGuildId + ":", error);
    }
  }

  for (const cachedGuild of client.guilds.cache.values()) {
    const guild = await client.guilds.fetch(cachedGuild.id).catch(() => null);
    if (guild) await lockExternalAppsAndActivities(guild).catch(error => console.error("[B4 Antinuke] Startup lockdown failed in guild " + guild.id + ":", error));
  }
});

client.on("guildCreate", async guild => {
  console.log("Joined server " + guild.name + " (" + guild.id + "). Run /antinuke-setup to configure its security log channel.");
  await lockExternalAppsAndActivities(guild).catch(error => console.error("[B4 Antinuke] Join lockdown failed in guild " + guild.id + ":", error));
  if (process.env.CLIENT_ID) {
    const rest = new REST({ version: "10" }).setToken(process.env.DISCORD_TOKEN);
    await rest.put(Routes.applicationGuildCommands(process.env.CLIENT_ID, guild.id), { body: commands })
      .then(() => console.log("[B4 Antinuke] Registered slash commands in new server " + guild.id + "."))
      .catch(error => console.error("[B4 Antinuke] Could not register commands in new server " + guild.id + ":", error));
  }
});
client.on("interactionCreate", async interaction => {
  try {
  if (interaction.isButton() && interaction.customId.startsWith("template:")) {
    const [, action, guildId, ownerId] = interaction.customId.split(":");
    if (interaction.user.id !== ownerId) {
      return interaction.reply({ ephemeral: true, content: "Only the person who started this preview can confirm it." });
    }
    const previewKey = guildId + ":" + ownerId;
    const pending = client.templatePreviews?.get(previewKey);
    if (!pending) return interaction.update({ content: "This template preview expired. Run /template again.", embeds: [], components: [] });
    client.templatePreviews.delete(previewKey);
    if (action === "cancel") {
      return interaction.update({ content: "Template cancelled. No channels were created.", embeds: [], components: [] });
    }
    await interaction.update({ content: "Applying the approved channel layout…", embeds: [], components: [] });
    const result = await applyTemplate(interaction.guild, pending.source);
    await interaction.editReply({
      content: `Template finished. Created **${result.created}** channels/categories. Failed: **${result.failed}**. Unsupported types skipped: **${result.skipped}**. Server settings: **${result.settingsApplied ? "applied" : "not applied or none available"}**. Role definitions were not copied. Existing channels were not changed or deleted.`
    });
    await log(interaction.guild, `Template layout applied by <@${ownerId}>. Created ${result.created}; failed ${result.failed}; skipped ${result.skipped}.`);
    return;
  }

  if (interaction.guild) {
    const activeOffenders = raidOffenders.get(interaction.guild.id);
    if (activeOffenders?.size) {
      const offender = activeOffenders.has(interaction.user.id);
      await log(interaction.guild,
        "🧾 **Interaction during active raid response**\\n" +
        "User: <@" + interaction.user.id + "> (" + interaction.user.id + ")\\n" +
        "Command: " + (interaction.commandName || interaction.customId || "component interaction") + "\\n" +
        "Channel: " + (interaction.channelId || "unknown") + "\\n" +
        "Matched confirmed offender list: " + (offender ? "yes" : "no") +
        ". Interaction metadata is context only and is not treated as proof of an attack."
      );
    }
  }
  if (!interaction.isChatInputCommand()) return;
  if (interaction.commandName === "antinuke-setup") {
    if (!interaction.guild) return interaction.reply({ ephemeral: true, content: "Use this command inside a server." });
    if (!interaction.memberPermissions?.has(PermissionFlagsBits.Administrator)) {
      return interaction.reply({ ephemeral: true, content: "Only server administrators can configure antinuke settings." });
    }

    const current = getGuildConfig(interaction.guild.id);
    const logChannel = interaction.options.getChannel("log_channel");
    const cleanupRole = interaction.options.getRole("cleanup_role");
    const jailRole = interaction.options.getRole("jail_role");
    const trustedInput = interaction.options.getString("trusted_admins");
    const patch = {};

    if (logChannel) {
      const botMember = interaction.guild.members.me;
      const botPermissions = botMember ? logChannel.permissionsFor(botMember) : null;
      if (!botPermissions?.has(PermissionFlagsBits.ViewChannel) || !botPermissions.has(PermissionFlagsBits.SendMessages)) {
        return interaction.reply({ ephemeral: true, content: "I need View Channel and Send Messages permissions in the selected security log channel." });
      }
      patch.logChannelId = logChannel.id;
    }
    if (cleanupRole) patch.cleanupRoleId = cleanupRole.id;
    if (jailRole) {
      const botMember = interaction.guild.members.me;
      if (!botMember?.permissions.has(PermissionFlagsBits.ManageRoles) || jailRole.position >= botMember.roles.highest.position) {
        return interaction.reply({ ephemeral: true, content: "I need Manage Roles, and the jail role must be below my highest role." });
      }
      patch.jailRoleId = jailRole.id;
    }
    if (trustedInput !== null) {
      const ids = trustedInput.split(/[\s,]+/).map(value => value.replace(/[<@!>]/g, "")).filter(Boolean);
      if (ids.some(id => !/^\d{17,20}$/.test(id))) {
        return interaction.reply({ ephemeral: true, content: "Trusted admins must be valid Discord user IDs, separated by commas." });
      }
      patch.trustedAdminIds = [...new Set(ids)];
    }

    const updated = Object.keys(patch).length
      ? await updateGuildConfig(interaction.guild.id, patch)
      : current;
    const channelText = updated.logChannelId ? "<#" + updated.logChannelId + ">" : "Not configured";
    const roleText = updated.cleanupRoleId ? "<@&" + updated.cleanupRoleId + ">" : "Administrator only";
    const jailText = updated.jailRoleId ? "<@&" + updated.jailRoleId + ">" : "Not configured (10-minute timeout fallback)";
    const trustedText = updated.trustedAdminIds.length
      ? updated.trustedAdminIds.map(id => "<@" + id + ">").join(", ")
      : "None";
    return interaction.reply({
      ephemeral: true,
      content: [
        Object.keys(patch).length ? "Server antinuke settings saved." : "Current server antinuke settings:",
        "Security log: " + channelText,
        "Channel cleanup role: " + roleText,
        "Raid jail role: " + jailText,
        "Trusted admins: " + trustedText,
        "Each Discord server has its own independent settings. Run /antinuke-setup without options to view them."
      ].join("\n")
    });
  }

  if (interaction.commandName === "undo-organize") {
    if (!interaction.guild) return interaction.reply({ ephemeral: true, content: "Use this command inside a server." });
    if (!interaction.memberPermissions?.has(PermissionFlagsBits.ManageChannels)) {
      return interaction.reply({ ephemeral: true, content: "You need Manage Channels permission to undo organization." });
    }
    const me = interaction.guild.members.me;
    if (!me?.permissions.has(PermissionFlagsBits.ManageChannels)) {
      return interaction.reply({ ephemeral: true, content: "I need Manage Channels permission to rename categories." });
    }

    await interaction.deferReply({ ephemeral: true });
    const channels = await interaction.guild.channels.fetch();
    let backup = guildConfigs[interaction.guild.id]?.organizeBackup;
    let usedAuditLog = false;

    // Older /organize runs did not save a backup. Try recovering prior names
    // from Discord's Channel Update audit-log changes (oldValue -> newValue).
    if (!Array.isArray(backup) || backup.length === 0) {
      if (!me.permissions.has(PermissionFlagsBits.ViewAuditLog)) {
        return interaction.editReply("No saved backup exists and I need View Audit Log permission to recover the previous category names.");
      }
      try {
        const audit = await interaction.guild.fetchAuditLogs({
          type: AuditLogEvent.ChannelUpdate,
          limit: 100
        });
        const recovered = new Map();
        for (const entry of audit.entries.values()) {
          const targetId = entry.target?.id;
          if (!targetId || recovered.has(targetId)) continue;
          const category = channels.get(targetId);
          if (!category || category.type !== ChannelType.GuildCategory) continue;
          const nameChange = entry.changes?.find(change => change.key === "name");
          if (!nameChange || typeof nameChange.old !== "string" || typeof nameChange.new !== "string") continue;
          // Only reverse a rename when the audit log's new name is still current.
          if (category.name !== nameChange.new) continue;
          recovered.set(targetId, { id: targetId, name: nameChange.old });
        }
        backup = [...recovered.values()];
        usedAuditLog = true;
      } catch (error) {
        console.error("[B4 Antinuke] Could not read channel update audit logs:", error);
        return interaction.editReply("I couldn't read the audit log. Give me View Audit Log permission and try again.");
      }
    }

    if (!Array.isArray(backup) || backup.length === 0) {
      return interaction.editReply("I couldn't find previous category names in the saved backup or the audit log. Discord may no longer have those rename entries.");
    }

    let restored = 0;
    let missing = 0;
    let failed = 0;
    for (const item of backup) {
      const category = channels.get(item.id);
      if (!category || category.type !== ChannelType.GuildCategory) {
        missing++;
        continue;
      }
      if (category.name === item.name) continue;
      try {
        await category.setName(item.name, "B4 Antinuke: undo category organization");
        restored++;
      } catch (error) {
        console.error("[B4 Antinuke] Could not restore category " + item.id + ":", error);
        failed++;
      }
    }
    if (!usedAuditLog && failed === 0) {
      delete guildConfigs[interaction.guild.id].organizeBackup;
      await saveGuildConfigs();
    }
    return interaction.editReply(`Undo finished. Restored **${restored}** categories. Missing: **${missing}**. Failed: **${failed}**.${usedAuditLog ? " Previous names were recovered from the audit log." : failed ? " The backup was kept so you can retry." : " Backup cleared."}`);
  }

  if (interaction.commandName === "organize") {
    if (!interaction.guild) return interaction.reply({ ephemeral: true, content: "Use this command inside a server." });
    if (!interaction.memberPermissions?.has(PermissionFlagsBits.ManageChannels)) {
      return interaction.reply({ ephemeral: true, content: "You need Manage Channels permission to organize category names." });
    }
    const me = interaction.guild.members.me;
    if (!me?.permissions.has(PermissionFlagsBits.ManageChannels)) {
      return interaction.reply({ ephemeral: true, content: "I need Manage Channels permission to rename categories." });
    }
    await interaction.deferReply({ ephemeral: true });
    const channels = await interaction.guild.channels.fetch();
    const categories = [...channels.values()].filter(channel => channel?.type === ChannelType.GuildCategory);
    let renamed = 0;
    let unchanged = 0;
    let failed = 0;
    const backup = categories.map(category => ({ id: category.id, name: category.name }));
    guildConfigs[interaction.guild.id] ||= {};
    guildConfigs[interaction.guild.id].organizeBackup = backup;
    await saveGuildConfigs();
    for (const category of categories) {
      const nextName = organizeCategoryName(category.name);
      if (nextName === category.name) {
        unchanged++;
        continue;
      }
      try {
        await category.setName(nextName, "B4 Antinuke: format existing category names");
        renamed++;
      } catch {
        failed++;
      }
    }
    return interaction.editReply(
      `Category organization finished. Renamed **${renamed}** categories. Already formatted: **${unchanged}**. Failed: **${failed}**. No categories or channels were created, moved, or deleted.`
    );
  }

  if (interaction.commandName === "unjail") {
    if (!interaction.guild) return interaction.reply({ ephemeral: true, content: "Use this command inside a server." });
    if (!interaction.memberPermissions?.has(PermissionFlagsBits.Administrator)) {
      return interaction.reply({ ephemeral: true, content: "Only server administrators can release jailed members." });
    }
    const jailRoleId = getGuildConfig(interaction.guild.id).jailRoleId;
    if (!jailRoleId) return interaction.reply({ ephemeral: true, content: "No jail role is configured. Run /antinuke-setup and select jail_role first." });
    const target = interaction.options.getUser("member", true);
    const member = await interaction.guild.members.fetch(target.id).catch(() => null);
    if (!member || !member.roles.cache.has(jailRoleId)) {
      return interaction.reply({ ephemeral: true, content: "That member is not in the configured jail role." });
    }
    if (!interaction.guild.members.me?.permissions.has(PermissionFlagsBits.ManageRoles)) {
      return interaction.reply({ ephemeral: true, content: "I need Manage Roles permission to release this member." });
    }
    await member.roles.remove(jailRoleId, "Administrator reviewed the antinuke incident and released the member.");
    const offenders = raidOffenders.get(interaction.guild.id);
    offenders?.delete(target.id);
    await log(interaction.guild, "🔓 <@" + target.id + "> was released from the antinuke jail by <@" + interaction.user.id + ">.");
    return interaction.reply({ ephemeral: true, content: "Released <@" + target.id + "> from the configured jail role." });
  }

  if (interaction.commandName === "log") {
    if (!interaction.guild) return interaction.reply({ ephemeral: true, content: "Use this command inside a server." });
    if (!interaction.memberPermissions?.has(PermissionFlagsBits.Administrator)) {
      return interaction.reply({ ephemeral: true, content: "Only server administrators can configure leave logs." });
    }
    const channel = interaction.options.getChannel("channel", true);
    const botMember = interaction.guild.members.me;
    const perms = botMember ? channel.permissionsFor(botMember) : null;
    if (!perms?.has(PermissionFlagsBits.ViewChannel) || !perms.has(PermissionFlagsBits.SendMessages)) {
      return interaction.reply({ ephemeral: true, content: "I need View Channel and Send Messages in that channel." });
    }
    guildConfigs[interaction.guild.id] = { ...getGuildConfig(interaction.guild.id), leaveLogChannelId: channel.id };
    await saveGuildConfigs();
    return interaction.reply({ ephemeral: true, content: "Member leave logs will now be posted in " + channel.toString() + " as: @user bye ho" });
  }
  if (interaction.commandName === "antinuke-status") {
    if (!interaction.guild) return interaction.reply({ ephemeral: true, content: "Use this command inside a server." });
    const config = getGuildConfig(interaction.guild.id);
    const channelText = config.logChannelId ? "<#" + config.logChannelId + ">" : "not configured; run /antinuke-setup";
    return interaction.reply({ ephemeral: true, content: "🛡️ Antinuke monitoring is online. Security log: " + channelText + ". Trusted admins: " + config.trustedAdminIds.length + "." });
  }
  if (interaction.commandName === "deletechannels") {
    if (!interaction.guild) {
      return interaction.reply({ ephemeral: true, content: "Use this command inside a server." });
    }
    const cleanupRoleId = getGuildConfig(interaction.guild.id).cleanupRoleId;
    const invokingMember = await interaction.guild.members.fetch(interaction.user.id).catch(() => null);
    const authorizedByRole = Boolean(cleanupRoleId && invokingMember?.roles.cache.has(cleanupRoleId));
    const authorizedByAdmin = interaction.memberPermissions?.has(PermissionFlagsBits.Administrator);
    if (!authorizedByAdmin && !authorizedByRole) {
      return interaction.reply({ ephemeral: true, content: "You need Administrator or the authorized channel-cleanup role to delete channels." });
    }
    const botMember = interaction.guild.members.me;
    if (!botMember?.permissions.has(PermissionFlagsBits.ManageChannels)) {
      return interaction.reply({ ephemeral: true, content: "I need Manage Channels permission to delete channels." });
    }
    if (interaction.options.getString("confirm") !== "DELETE CHANNELS") {
      return interaction.reply({ ephemeral: true, content: 'Confirmation did not match. Type exactly: DELETE CHANNELS' });
    }
    const guild = interaction.guild;
    const logChannelId = getGuildConfig(guild.id).logChannelId;
    if (!logChannelId || !await guild.channels.fetch(logChannelId).catch(() => null)) {
      return interaction.reply({ ephemeral: true, content: "Configure a valid security log channel first with /antinuke-setup log_channel. The log channel is always excluded from cleanup." });
    }
    await interaction.reply({ ephemeral: true, content: "Cleanup started. Deleting channels except this server’s configured security log channel…" });
    const channels = [...(await guild.channels.fetch()).values()].filter(c => c && c.id !== logChannelId);
    let deleted = 0;
    let failed = 0;
    for (const channel of channels) {
      try {
        await channel.delete("Administrator-authorized channel cleanup");
        deleted++;
      } catch {
        failed++;
      }
    }
    await log(guild, `Channel cleanup by administrator <@${interaction.user.id}>. Deleted: ${deleted}; failed: ${failed}.`);
    return interaction.followUp({ ephemeral: true, content: `Channel cleanup finished. Deleted: **${deleted}**. Failed: **${failed}**. The configured security log channel was excluded.` });
  }

  if (interaction.commandName === "template") {
    if (!interaction.guild) return interaction.reply({ ephemeral: true, content: "Use this command inside a server." });
    if (!interaction.memberPermissions?.has(PermissionFlagsBits.ManageChannels)) {
      return interaction.reply({ ephemeral: true, content: "You need Manage Channels permission to use this command." });
    }
    const me = interaction.guild.members.me;
    if (!me?.permissions.has(PermissionFlagsBits.ManageChannels) || !me.permissions.has(PermissionFlagsBits.ManageRoles)) {
      return interaction.reply({ ephemeral: true, content: "I need Manage Channels and Manage Roles permissions to create the template layout and apply channel permissions." });
    }
    const code = getTemplateCode(interaction.options.getString("link", true));
    if (!code) return interaction.reply({ ephemeral: true, content: "That doesn't look like a valid Discord template link or code." });
    await interaction.deferReply({ ephemeral: true });
    let template;
    try {
      const response = await fetch(`https://discord.com/api/v10/guilds/templates/${encodeURIComponent(code)}`);
      if (!response.ok) throw new Error(`Template lookup returned HTTP ${response.status}`);
      template = await response.json();
    } catch (error) {
      return interaction.editReply("I couldn't load that template. Check the link and make sure the template is public and valid.");
    }
    const source = template.serialized_source_guild || template.serializedSourceGuild;
    const channels = source?.channels;
    if (!Array.isArray(channels) || channels.length === 0) {
      return interaction.editReply("That template has no readable channel layout.");
    }
    const supported = channels.filter(c => channelType(c.type) !== null);
    const categories = supported.filter(c => c.type === ChannelType.GuildCategory);
    const others = supported.filter(c => c.type !== ChannelType.GuildCategory);
    const preview = supported.slice(0, 35).map(previewChannel).join("\n");
    const embed = new EmbedBuilder()
      .setColor(0xD71920)
      .setTitle(`Template preview: ${template.name || "Discord server"}`)
      .setDescription(`${preview}${supported.length > 35 ? `\n…and ${supported.length - 35} more` : ""}`)
      .addFields(
        { name: "Categories", value: String(categories.length), inline: true },
        { name: "Other channels", value: String(others.length), inline: true },
        { name: "Total to create", value: String(supported.length), inline: true },
        { name: "Role copying", value: "Disabled", inline: true },
        { name: "Server settings", value: "Included where supported", inline: true },
        { name: "Permission overwrites", value: "Compatible @everyone and existing-member rules", inline: true }
      )
      .setFooter({ text: "Copies supported server settings, channel layout and compatible channel permissions. Roles are never copied; existing channels are not deleted." });
    client.templatePreviews ||= new Map();
    const previewKey = interaction.guild.id + ":" + interaction.user.id;
    client.templatePreviews.set(previewKey, { source });
    const row = new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId(`template:confirm:${interaction.guild.id}:${interaction.user.id}`).setLabel("Create channels").setStyle(ButtonStyle.Danger),
      new ButtonBuilder().setCustomId(`template:cancel:${interaction.guild.id}:${interaction.user.id}`).setLabel("Cancel").setStyle(ButtonStyle.Secondary)
    );
    const message = await interaction.editReply({ embeds: [embed], components: [row] });
    const collector = message.createMessageComponentCollector({ time: 60_000, max: 1 });
    collector.on("end", collected => {
      if (collected.size === 0) {
        client.templatePreviews?.delete(interaction.guild.id + ":" + interaction.user.id);
        interaction.editReply({ content: "Template preview expired. No channels were created.", embeds: [], components: [] }).catch(() => {});
      }
    });
  }
  } catch (error) {
    console.error("[B4 Antinuke] Interaction handler failed:", error);
    if (interaction.isRepliable()) {
      const payload = { ephemeral: true, content: "Something went wrong while handling that command. Check my permissions and the server setup, then try again." };
      if (interaction.deferred || interaction.replied) await interaction.followUp(payload).catch(() => {});
      else await interaction.reply(payload).catch(() => {});
    }
  }
});
const requiredEnvironment = ["DISCORD_TOKEN", "CLIENT_ID"];
const missingEnvironment = requiredEnvironment.filter(name => !process.env[name]?.trim());
if (missingEnvironment.length) throw new Error("Missing required environment variables: " + missingEnvironment.join(", "));

client.login(process.env.DISCORD_TOKEN).catch(error => {
  console.error("[B4 Antinuke] Discord login failed. Check DISCORD_TOKEN.", error);
  process.exitCode = 1;
});
