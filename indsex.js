require('dotenv').config();
const fs = require('fs');
const path = require('path');
const {
  Client,
  GatewayIntentBits,
  Partials,
  REST,
  Routes,
  SlashCommandBuilder,
  PermissionFlagsBits,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelSelectMenuBuilder,
  RoleSelectMenuBuilder,
  StringSelectMenuBuilder,
  ChannelType,
  EmbedBuilder,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
  AuditLogEvent,
  MessageFlags,
} = require('discord.js');

const CONFIG_PATH = path.join(__dirname, 'config.json');
const PAGE_SIZE = 25;

const CODE_LIMIT_MAX = 10;
const CODE_LIMIT_WINDOW_MS = 24 * 60 * 60 * 1000; // 24 ساعة
const CODE_SPAM_MUTE_MS = 6 * 60 * 60 * 1000; // 6 ساعات
const codeUsageLimits = new Map(); // key: `${guildId}:${userId}` -> [timestamps]

function createDefaultGuildConfig() {
  return {
    verification: {},
    welcome: {},
    autoRoleId: null,
    adminPanel: {
      staffRoleId: null,
      triggerCode: '!عقوبة',
      targetRoleId: null,
      warn1RoleId: null,
      warn2RoleId: null,
      warnings: {},
    },
    logs: {
      punishmentsChannelId: null,
      bansKicksChannelId: null,
      channelsLogId: null,
    },
  };
}

function loadConfig() {
  if (!fs.existsSync(CONFIG_PATH)) {
    fs.writeFileSync(CONFIG_PATH, JSON.stringify({ guilds: {} }, null, 2));
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : { guilds: {} };
  } catch {
    return { guilds: {} };
  }
}

function saveConfig(data) {
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(data, null, 2));
}

function getGuildConfig(guildId) {
  const cfg = loadConfig();
  if (!cfg.guilds[guildId]) {
    cfg.guilds[guildId] = createDefaultGuildConfig();
    saveConfig(cfg);
  }
  return cfg.guilds[guildId];
}

function updateGuildConfig(guildId, mutator) {
  const cfg = loadConfig();
  const guildCfg = cfg.guilds[guildId] || createDefaultGuildConfig();
  mutator(guildCfg);
  cfg.guilds[guildId] = guildCfg;
  saveConfig(cfg);
  return guildCfg;
}

function isValidHttpUrl(value) {
  if (!value) return false;
  try {
    const u = new URL(value.trim());
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

function buildMainAdminPanelEmbed(cfg, guildId) {
  return new EmbedBuilder()
    .setTitle('🛡️ لوحة الإدارة والعقوبات')
    .setDescription(
      [
        `السيرفر: \`${guildId}\` — اختر الإجراء المطلوب من الأزرار بالأسفل:`,
        `• رتبة التحذير الأول: ${cfg.adminPanel.warn1RoleId ? `<@&${cfg.adminPanel.warn1RoleId}>` : 'غير محددة'}`,
        `• رتبة التحذير الثاني: ${cfg.adminPanel.warn2RoleId ? `<@&${cfg.adminPanel.warn2RoleId}>` : 'غير محددة'}`,
        '• التحذير الثالث: **طرد تلقائي من السيرفر**',
      ].join('\n')
    )
    .setColor(0x5865f2);
}

function buildMainAdminPanelRow(guildId) {
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(`adm_mute_${guildId}`).setLabel('كتم').setStyle(ButtonStyle.Danger),
    new ButtonBuilder().setCustomId(`adm_warn_${guildId}`).setLabel('تحذير').setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId(`adm_unmute_${guildId}`).setLabel('إزالة الكتم').setStyle(ButtonStyle.Success),
    new ButtonBuilder().setCustomId(`adm_unwarn_${guildId}`).setLabel('إزالة التحذير').setStyle(ButtonStyle.Primary)
  );
}

async function getCandidateMembers(guild, cfg, action) {
  const targetRoleId = cfg.adminPanel?.targetRoleId;
  if (!targetRoleId) return [];

  await guild.members.fetch().catch(() => {});
  let list = [...guild.members.cache.filter((m) => !m.user.bot && m.roles.cache.has(targetRoleId)).values()];

  if (action === 'adm_unmute') {
    list = list.filter((m) => m.isCommunicationDisabled());
  } else if (action === 'adm_unwarn') {
    const warns = cfg.adminPanel?.warnings || {};
    list = list.filter((m) => (warns[m.id] || 0) > 0);
  }

  return list;
}

function buildPagedMemberComponents(members, cfg, guildId, action, page) {
  const totalPages = Math.max(1, Math.ceil(members.length / PAGE_SIZE));
  const safePage = Math.min(Math.max(0, page), totalPages - 1);
  const slice = members.slice(safePage * PAGE_SIZE, (safePage + 1) * PAGE_SIZE);

  const options = slice.map((m) => ({
    label: m.user.tag.slice(0, 100),
    value: m.id,
    description: `تحذيرات: ${cfg.adminPanel?.warnings?.[m.id] || 0}`,
  }));

  const select = new StringSelectMenuBuilder()
    .setCustomId(`admsel_${action}_${guildId}`)
    .setPlaceholder(`اختر العضو (صفحة ${safePage + 1} من ${totalPages})`)
    .addOptions(options);

  const navRow = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(`admp_prev_${action}_${guildId}_${safePage}`)
      .setLabel('السابق')
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(safePage === 0),
    new ButtonBuilder()
      .setCustomId(`admp_next_${action}_${guildId}_${safePage}`)
      .setLabel('التالي')
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(safePage >= totalPages - 1),
    new ButtonBuilder()
      .setCustomId(`adm_back_${guildId}`)
      .setLabel('الرجوع للوحة كاملة')
      .setStyle(ButtonStyle.Primary)
  );

  return {
    content: `اختر العضو المطلوب — صفحة **${safePage + 1}** / **${totalPages}** (الإجمالي: ${members.length}):`,
    components: [new ActionRowBuilder().addComponents(select), navRow],
  };
}

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMembers,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
    GatewayIntentBits.Moderation,
  ],
  partials: [Partials.Channel],
});

const setupSessions = new Map();
const pendingAction = new Map();
const pendingVerifyDecision = new Map(); // key: `${guildId}:${messageId}`
const openPanelGrants = new Map(); // key: `${guildId}:${messageId}` -> adminUserId

const commands = [
  new SlashCommandBuilder()
    .setName('اثبات_هوية')
    .setDescription('إعداد وإرسال بانل التقديم على إثبات الهوية')
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator),
  new SlashCommandBuilder()
    .setName('ترحيب_الاعضاء')
    .setDescription('إعداد رسالة وصورة الترحيب بالأعضاء الجدد')
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator),
  new SlashCommandBuilder()
    .setName('رتبة_تلقائية')
    .setDescription('تحديد رتبة تُمنح تلقائياً عند دخول العضو')
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator),
  new SlashCommandBuilder()
    .setName('ادارة')
    .setDescription('إعداد لوحة الإدارة والعقوبات وكود التفعيل')
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator),
  new SlashCommandBuilder()
    .setName('تفاصيل_السيرفر')
    .setDescription('عرض تقرير شامل عن السيرفر وعدد الأعضاء في كل رتبة')
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator),
  new SlashCommandBuilder()
    .setName('سجلات')
    .setDescription('إعداد قنوات سجلات العقوبات والطرد والقنوات')
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator),
].map((c) => c.toJSON());

client.once('clientReady', async () => {
  const token = process.env.DISCORD_TOKEN;
  const clientId = process.env.CLIENT_ID || client.user.id;
  if (token && clientId) {
    const rest = new REST({ version: '10' }).setToken(token);
    try {
      await rest.put(Routes.applicationCommands(clientId), { body: commands });
      console.log(`✅ Commands registered for ${client.user.tag}`);
    } catch (err) {
      console.error('❌ Failed to register slash commands:', err);
    }
  }
});

// ================= أحداث الدخول والخروج والسجلات =================

client.on('guildMemberAdd', async (member) => {
  const cfg = getGuildConfig(member.guild.id);

  if (cfg.autoRoleId) {
    const role = member.guild.roles.cache.get(cfg.autoRoleId);
    if (role) {
      await member.roles.add(role, 'رتبة تلقائية عند الدخول').catch(() => {});
    }
  }

  if (cfg.welcome?.channelId) {
    const channel = member.guild.channels.cache.get(cfg.welcome.channelId);
    if (channel && channel.isTextBased()) {
      const text = (cfg.welcome.message || 'أهلاً بك {user} في {server}!')
        .replaceAll('{user}', `<@${member.id}>`)
        .replaceAll('{server}', member.guild.name);

      const embed = new EmbedBuilder()
        .setTitle('مرحباً بك!')
        .setDescription(text)
        .setColor(0x2b2d31)
        .setThumbnail(member.user.displayAvatarURL());

      if (isValidHttpUrl(cfg.welcome.imageUrl)) {
        embed.setImage(cfg.welcome.imageUrl.trim());
      }

      await channel.send({ content: `<@${member.id}>`, embeds: [embed] }).catch(() => {});
    }
  }
});

client.on('guildMemberRemove', async (member) => {
  const cfg = getGuildConfig(member.guild.id);
  const logChId = cfg.logs?.bansKicksChannelId;
  if (!logChId) return;

  const logChannel = member.guild.channels.cache.get(logChId);
  if (!logChannel || !logChannel.isTextBased()) return;

  let executorText = 'غير معروف (قد يكون خروجاً ذاتياً)';
  let actionType = 'خروج / طرد';
  let reason = 'غير مذكور';

  try {
    const logs = await member.guild.fetchAuditLogs({
      type: AuditLogEvent.MemberKick,
      limit: 5,
    });
    const entry = logs.entries.find(
      (e) => e.targetId === member.id && Date.now() - e.createdTimestamp < 10000
    );
    if (entry) {
      actionType = 'طرد (Kick)';
      executorText = entry.executor ? `${entry.executor.tag} (${entry.executor.id})` : 'إداري';
      reason = entry.reason || 'غير مذكور';
    }
  } catch (_) {}

  const embed = new EmbedBuilder()
    .setTitle(`📤 سجل ${actionType}`)
    .addFields(
      { name: 'العضو', value: `${member.user.tag} (${member.id})`, inline: true },
      { name: 'بواسطة', value: executorText, inline: true },
      { name: 'التاريخ', value: `<t:${Math.floor(Date.now() / 1000)}:F>`, inline: false },
      { name: 'السبب', value: reason, inline: false }
    )
    .setColor(0xed4245);

  await logChannel.send({ embeds: [embed] }).catch(() => {});
});

client.on('channelCreate', async (channel) => {
  if (!channel.guild) return;
  const cfg = getGuildConfig(channel.guild.id);
  const logChId = cfg.logs?.channelsLogId;
  if (!logChId) return;

  const logChannel = channel.guild.channels.cache.get(logChId);
  if (!logChannel || !logChannel.isTextBased()) return;

  let executorText = 'غير معروف';
  try {
    const logs = await channel.guild.fetchAuditLogs({
      type: AuditLogEvent.ChannelCreate,
      limit: 5,
    });
    const entry = logs.entries.find(
      (e) => e.targetId === channel.id && Date.now() - e.createdTimestamp < 10000
    );
    if (entry?.executor) executorText = `${entry.executor.tag} (${entry.executor.id})`;
  } catch (_) {}

  const embed = new EmbedBuilder()
    .setTitle('➕ تم إنشاء قناة')
    .addFields(
      { name: 'القناة', value: `${channel.name} (${channel.id})`, inline: true },
      { name: 'بواسطة', value: executorText, inline: true },
      { name: 'التاريخ', value: `<t:${Math.floor(Date.now() / 1000)}:F>`, inline: false }
    )
    .setColor(0x57f287);

  await logChannel.send({ embeds: [embed] }).catch(() => {});
});

client.on('channelDelete', async (channel) => {
  if (!channel.guild) return;
  const cfg = getGuildConfig(channel.guild.id);
  const logChId = cfg.logs?.channelsLogId;
  if (!logChId) return;

  const logChannel = channel.guild.channels.cache.get(logChId);
  if (!logChannel || !logChannel.isTextBased()) return;

  let executorText = 'غير معروف';
  try {
    const logs = await channel.guild.fetchAuditLogs({
      type: AuditLogEvent.ChannelDelete,
      limit: 5,
    });
    const entry = logs.entries.find(
      (e) => e.targetId === channel.id && Date.now() - e.createdTimestamp < 10000
    );
    if (entry?.executor) executorText = `${entry.executor.tag} (${entry.executor.id})`;
  } catch (_) {}

  const embed = new EmbedBuilder()
    .setTitle('🗑️ تم حذف قناة')
    .addFields(
      { name: 'القناة', value: `${channel.name || 'غير معروف'} (${channel.id})`, inline: true },
      { name: 'بواسطة', value: executorText, inline: true },
      { name: 'التاريخ', value: `<t:${Math.floor(Date.now() / 1000)}:F>`, inline: false }
    )
    .setColor(0xfee75c);

  await logChannel.send({ embeds: [embed] }).catch(() => {});
});

// ================= كود تفعيل لوحة الإدارة (ليمت 10/24h + كتم 6h + زر 10 ثواني) =================

client.on('messageCreate', async (message) => {
  if (!message.guild || message.author.bot || !message.channel.isTextBased()) return;
  const cfg = getGuildConfig(message.guild.id);
  const code = (cfg.adminPanel?.triggerCode || '!عقوبة').trim();

  if (message.content.trim() !== code) return;

  await message.delete().catch(() => {});

  // فحص الليمت: 10 مرات خلال 24 ساعة
  const now = Date.now();
  const limitKey = `${message.guild.id}:${message.author.id}`;
  const recentUses = (codeUsageLimits.get(limitKey) || []).filter(
    (timestamp) => now - timestamp < CODE_LIMIT_WINDOW_MS
  );
  recentUses.push(now);
  codeUsageLimits.set(limitKey, recentUses);

  if (recentUses.length > CODE_LIMIT_MAX) {
    codeUsageLimits.delete(limitKey);

    const member =
      message.member || (await message.guild.members.fetch(message.author.id).catch(() => null));

    if (member) {
      const muted = await member
        .timeout(CODE_SPAM_MUTE_MS, 'تجاوز الحد المسموح لاستخدام كود لوحة الإدارة (سبام)')
        .catch(() => null);

      if (muted) {
        await sendPunishmentLog(message.guild, {
          punishment: 'كتم تلقائي (6 ساعات) — سبام كود التفعيل',
          target: message.author,
          moderator: client.user,
        });

        const muteNotice = await message.channel
          .send({
            content: `🔇 تم كتم <@${message.author.id}> لمدة **6 ساعات** لتجاوز الحد المسموح (${CODE_LIMIT_MAX} مرات / 24 ساعة).`,
          })
          .catch(() => null);
        if (muteNotice) setTimeout(() => muteNotice.delete().catch(() => {}), 6000);
      }
    }
    return;
  }

  // فحص الرتبة المسموح لها
  const staffRoleId = cfg.adminPanel?.staffRoleId;
  const member =
    message.member || (await message.guild.members.fetch(message.author.id).catch(() => null));
  const hasRole = staffRoleId && member?.roles.cache.has(staffRoleId);

  if (!hasRole) {
    const remaining = CODE_LIMIT_MAX - recentUses.length;
    const warnMsg = await message.channel
      .send({
        content: `❌ ${message.author} لا تملك الرتبة المسموح لها باستخدام لوحة الإدارة. (متبقي لك ${remaining} محاولات قبل الكتم التلقائي)`,
      })
      .catch(() => null);
    if (warnMsg) setTimeout(() => warnMsg.delete().catch(() => {}), 5000);
    return;
  }

  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(`open_admin_panel_${message.guild.id}`)
      .setLabel('فتح لوحة الإدارة')
      .setStyle(ButtonStyle.Primary)
  );

  const btnMsg = await message.channel
    .send({
      content: `🛡️ <@${message.author.id}> اضغط لفتح لوحة الإدارة (تُحذف خلال 10 ثوانٍ):`,
      components: [row],
    })
    .catch(() => null);

  if (!btnMsg) return;

  const grantKey = `${message.guild.id}:${btnMsg.id}`;
  openPanelGrants.set(grantKey, message.author.id);

  setTimeout(async () => {
    openPanelGrants.delete(grantKey);
    await btnMsg.delete().catch(() => {});
  }, 10_000);
});

// ================= التفاعلات =================

client.on('interactionCreate', async (interaction) => {
  const guild = interaction.guild;
  if (!guild) return;

  // --- زر فتح لوحة الإدارة المؤقت ---
  if (interaction.isButton() && interaction.customId.startsWith('open_admin_panel_')) {
    const grantKey = `${guild.id}:${interaction.message.id}`;
    const allowedAdminId = openPanelGrants.get(grantKey);

    if (!allowedAdminId || interaction.user.id !== allowedAdminId) {
      return interaction.reply({
        content: 'مش مسموح لك استخدام الامر',
        flags: MessageFlags.Ephemeral,
      });
    }

    openPanelGrants.delete(grantKey);
    await interaction.message.delete().catch(() => {});

    const cfg = getGuildConfig(guild.id);
    return interaction.reply({
      embeds: [buildMainAdminPanelEmbed(cfg, guild.id)],
      components: [buildMainAdminPanelRow(guild.id)],
      flags: MessageFlags.Ephemeral,
    });
  }

  // --- أوامر السلاش ---
  if (interaction.isChatInputCommand()) {
    const { commandName, guildId, user } = interaction;

    if (commandName === 'تفاصيل_السيرفر') {
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      await guild.members.fetch().catch(() => {});

      const textChannels = guild.channels.cache.filter((c) => c.type === ChannelType.GuildText).size;
      const voiceChannels = guild.channels.cache.filter((c) => c.type === ChannelType.GuildVoice).size;
      const roles = guild.roles.cache
        .filter((r) => r.id !== guild.id)
        .sort((a, b) => b.position - a.position);

      const rolesSummary =
        roles
          .map((r) => `• ${r}: **${r.members.size}** عضو`)
          .join('\n')
          .slice(0, 3800) || 'لا توجد رتب';

      const embed = new EmbedBuilder()
        .setTitle(`📊 تفاصيل السيرفر: ${guild.name}`)
        .addFields(
          { name: 'عدد الأعضاء', value: `${guild.memberCount}`, inline: true },
          { name: 'القنوات الكتابية', value: `${textChannels}`, inline: true },
          { name: 'القنوات الصوتية', value: `${voiceChannels}`, inline: true },
          { name: 'عدد الرتب', value: `${roles.size}`, inline: true },
          { name: 'الأعضاء حسب الرتبة', value: rolesSummary, inline: false }
        )
        .setColor(0x2b2d31);

      return interaction.editReply({ embeds: [embed] });
    }

    if (commandName === 'اثبات_هوية') {
      setupSessions.set(`${guildId}:${user.id}`, { flow: 'verify', step: 'panel_channel', data: {} });
      const menu = new ChannelSelectMenuBuilder()
        .setCustomId('setup_verify_panel_channel')
        .setPlaceholder('1/6 اختر قناة بانل التقديم')
        .setChannelTypes(ChannelType.GuildText);

      return interaction.reply({
        content: 'إعداد **إثبات الهوية** — الخطوة 1/6: اختر القناة التي سيُرسل فيها بانل التقديم.',
        components: [new ActionRowBuilder().addComponents(menu)],
        flags: MessageFlags.Ephemeral,
      });
    }

    if (commandName === 'ترحيب_الاعضاء') {
      setupSessions.set(`${guildId}:${user.id}`, { flow: 'welcome', step: 'channel', data: {} });
      const menu = new ChannelSelectMenuBuilder()
        .setCustomId('setup_welcome_channel')
        .setPlaceholder('اختر قناة الترحيب بالأعضاء الجدد')
        .setChannelTypes(ChannelType.GuildText);

      return interaction.reply({
        content: 'إعداد **ترحيب الأعضاء** — اختر القناة التي سيُرسل فيها الترحيب.',
        components: [new ActionRowBuilder().addComponents(menu)],
        flags: MessageFlags.Ephemeral,
      });
    }

    if (commandName === 'رتبة_تلقائية') {
      const menu = new RoleSelectMenuBuilder()
        .setCustomId('setup_autorole')
        .setPlaceholder('اختر الرتبة التلقائية عند الدخول');

      return interaction.reply({
        content: 'اختر الرتبة التي سيحصل عليها العضو تلقائياً فور دخوله السيرفر:',
        components: [new ActionRowBuilder().addComponents(menu)],
        flags: MessageFlags.Ephemeral,
      });
    }

    if (commandName === 'ادارة') {
      setupSessions.set(`${guildId}:${user.id}`, { flow: 'admin_panel', step: 'staff_role', data: {} });
      const menu = new RoleSelectMenuBuilder()
        .setCustomId('setup_admin_staff_role')
        .setPlaceholder('1/5 اختر رتبة المسؤول عن لوحة الإدارة');

      return interaction.reply({
        content: 'إعداد **لوحة الإدارة** — الخطوة 1/5: اختر الرتبة المسموح لها بتفعيل اللوحة.',
        components: [new ActionRowBuilder().addComponents(menu)],
        flags: MessageFlags.Ephemeral,
      });
    }

    if (commandName === 'سجلات') {
      setupSessions.set(`${guildId}:${user.id}`, { flow: 'logs', step: 'punishments', data: {} });
      const menu = new ChannelSelectMenuBuilder()
        .setCustomId('setup_logs_punishments')
        .setPlaceholder('1/3 اختر قناة سجلات العقوبات')
        .setChannelTypes(ChannelType.GuildText);

      return interaction.reply({
        content: 'إعداد **السجلات** — الخطوة 1/3: اختر قناة سجلات العقوبات.',
        components: [new ActionRowBuilder().addComponents(menu)],
        flags: MessageFlags.Ephemeral,
      });
    }
  }

  // --- قوائم اختيار القنوات والرتب (الإعداد) ---
  if (interaction.isChannelSelectMenu()) {
    const channelId = interaction.values[0];

    if (interaction.customId === 'setup_verify_panel_channel') {
      const session = setupSessions.get(`${guild.id}:${interaction.user.id}`) || { data: {} };
      session.data.panelChannelId = channelId;
      setupSessions.set(`${guild.id}:${interaction.user.id}`, session);

      const menu = new ChannelSelectMenuBuilder()
        .setCustomId('setup_verify_review_channel')
        .setPlaceholder('2/6 اختر قناة استلام طلبات المتقدمين')
        .setChannelTypes(ChannelType.GuildText);

      return interaction.update({
        content: 'إعداد **إثبات الهوية** — الخطوة 2/6: اختر قناة استلام طلبات المتقدمين.',
        components: [new ActionRowBuilder().addComponents(menu)],
      });
    }

    if (interaction.customId === 'setup_verify_review_channel') {
      const session = setupSessions.get(`${guild.id}:${interaction.user.id}`) || { data: {} };
      session.data.reviewChannelId = channelId;
      setupSessions.set(`${guild.id}:${interaction.user.id}`, session);

      const modal = new ModalBuilder().setCustomId('modal_verify_content').setTitle('3/6 نص وصورة بانل التقديم');
      const msgInput = new TextInputBuilder()
        .setCustomId('verify_message')
        .setLabel('الرسالة التي تظهر في البانل')
        .setStyle(TextInputStyle.Paragraph)
        .setRequired(true);

      const imgInput = new TextInputBuilder()
        .setCustomId('verify_image')
        .setLabel('رابط الصورة المدمجة (اختياري)')
        .setStyle(TextInputStyle.Short)
        .setRequired(false);

      modal.addComponents(
        new ActionRowBuilder().addComponents(msgInput),
        new ActionRowBuilder().addComponents(imgInput)
      );
      return interaction.showModal(modal);
    }

    if (interaction.customId === 'setup_welcome_channel') {
      const session = setupSessions.get(`${guild.id}:${interaction.user.id}`) || { data: {} };
      session.data.channelId = channelId;
      setupSessions.set(`${guild.id}:${interaction.user.id}`, session);

      const modal = new ModalBuilder().setCustomId('modal_welcome_content').setTitle('رسالة وصورة الترحيب');
      const msgInput = new TextInputBuilder()
        .setCustomId('welcome_message')
        .setLabel('رسالة الترحيب ({user} للعضو، {server} للسيرفر)')
        .setStyle(TextInputStyle.Paragraph)
        .setRequired(true);

      const imgInput = new TextInputBuilder()
        .setCustomId('welcome_image')
        .setLabel('رابط صورة الترحيب (اختياري)')
        .setStyle(TextInputStyle.Short)
        .setRequired(false);

      modal.addComponents(
        new ActionRowBuilder().addComponents(msgInput),
        new ActionRowBuilder().addComponents(imgInput)
      );
      return interaction.showModal(modal);
    }

    if (interaction.customId === 'setup_logs_punishments') {
      const session = setupSessions.get(`${guild.id}:${interaction.user.id}`) || { data: {} };
      session.data.punishmentsChannelId = channelId;
      setupSessions.set(`${guild.id}:${interaction.user.id}`, session);

      const menu = new ChannelSelectMenuBuilder()
        .setCustomId('setup_logs_bans_kicks')
        .setPlaceholder('2/3 اختر قناة سجل الطرد')
        .setChannelTypes(ChannelType.GuildText);

      return interaction.update({
        content: 'إعداد **السجلات** — الخطوة 2/3: اختر قناة سجل الأعضاء المطرودين.',
        components: [new ActionRowBuilder().addComponents(menu)],
      });
    }

    if (interaction.customId === 'setup_logs_bans_kicks') {
      const session = setupSessions.get(`${guild.id}:${interaction.user.id}`) || { data: {} };
      session.data.bansKicksChannelId = channelId;
      setupSessions.set(`${guild.id}:${interaction.user.id}`, session);

      const menu = new ChannelSelectMenuBuilder()
        .setCustomId('setup_logs_channels')
        .setPlaceholder('3/3 اختر قناة سجل إنشاء/حذف القنوات')
        .setChannelTypes(ChannelType.GuildText);

      return interaction.update({
        content: 'إعداد **السجلات** — الخطوة 3/3: اختر قناة سجل إنشاء وحذف القنوات.',
        components: [new ActionRowBuilder().addComponents(menu)],
      });
    }

    if (interaction.customId === 'setup_logs_channels') {
      const session = setupSessions.get(`${guild.id}:${interaction.user.id}`) || { data: {} };
      updateGuildConfig(guild.id, (cfg) => {
        cfg.logs = {
          punishmentsChannelId: session.data.punishmentsChannelId,
          bansKicksChannelId: session.data.bansKicksChannelId,
          channelsLogId: channelId,
        };
      });
      setupSessions.delete(`${guild.id}:${interaction.user.id}`);

      return interaction.update({
        content: '✅ تم حفظ جميع قنوات السجلات بنجاح!',
        components: [],
      });
    }
  }

  if (interaction.isRoleSelectMenu()) {
    const roleId = interaction.values[0];

    if (interaction.customId === 'setup_autorole') {
      updateGuildConfig(guild.id, (cfg) => {
        cfg.autoRoleId = roleId;
      });
      return interaction.update({
        content: `✅ تم تعيين الرتبة التلقائية إلى <@&${roleId}>.`,
        components: [],
      });
    }

    if (interaction.customId === 'setup_verify_approve_role') {
      const session = setupSessions.get(`${guild.id}:${interaction.user.id}`) || { data: {} };
      session.data.approveRoleId = roleId;
      setupSessions.set(`${guild.id}:${interaction.user.id}`, session);

      const menu = new RoleSelectMenuBuilder()
        .setCustomId('setup_verify_reject_role')
        .setPlaceholder('5/6 اختر رتبة الرفض (تُمنح عند الرفض)');

      return interaction.update({
        content: 'إعداد **إثبات الهوية** — الخطوة 5/6: اختر الرتبة التي تُمنح عند رفض الطلب.',
        components: [new ActionRowBuilder().addComponents(menu)],
      });
    }

    if (interaction.customId === 'setup_verify_reject_role') {
      const session = setupSessions.get(`${guild.id}:${interaction.user.id}`) || { data: {} };
      session.data.rejectRoleId = roleId;
      setupSessions.set(`${guild.id}:${interaction.user.id}`, session);

      const menu = new RoleSelectMenuBuilder()
        .setCustomId('setup_verify_staff_role')
        .setPlaceholder('6/6 اختر رتبة الإداريين المراجعين');

      return interaction.update({
        content: 'إعداد **إثبات الهوية** — الخطوة 6/6: اختر رتبة الإداريين الذين يمكنهم القبول أو الرفض.',
        components: [new ActionRowBuilder().addComponents(menu)],
      });
    }

    if (interaction.customId === 'setup_verify_staff_role') {
      const session = setupSessions.get(`${guild.id}:${interaction.user.id}`) || { data: {} };
      session.data.staffRoleId = roleId;

      updateGuildConfig(guild.id, (cfg) => {
        cfg.verification = { ...session.data };
      });

      const panelChannel = guild.channels.cache.get(session.data.panelChannelId);
      if (panelChannel && panelChannel.isTextBased()) {
        const embed = new EmbedBuilder()
          .setTitle('🪪 إثبات الهوية')
          .setDescription(session.data.message)
          .setColor(0x5865f2);

        if (isValidHttpUrl(session.data.imageUrl)) {
          embed.setImage(session.data.imageUrl.trim());
        }

        const btnRow = new ActionRowBuilder().addComponents(
          new ButtonBuilder()
            .setCustomId('verify_open_modal')
            .setLabel('تقديم إثبات هوية')
            .setStyle(ButtonStyle.Primary)
        );

        await panelChannel.send({ embeds: [embed], components: [btnRow] });
      }

      setupSessions.delete(`${guild.id}:${interaction.user.id}`);
      return interaction.update({
        content: '✅ تم إرسال بانل إثبات الهوية وحفظ جميع الإعدادات بنجاح!',
        components: [],
      });
    }

    if (interaction.customId === 'setup_admin_staff_role') {
      const session = setupSessions.get(`${guild.id}:${interaction.user.id}`) || { data: {} };
      session.data.staffRoleId = roleId;
      setupSessions.set(`${guild.id}:${interaction.user.id}`, session);

      const modal = new ModalBuilder().setCustomId('modal_admin_code').setTitle('2/5 كود تفعيل لوحة الإدارة');
      const codeInput = new TextInputBuilder()
        .setCustomId('trigger_code')
        .setLabel('كود التفعيل (مثال: !عقوبة)')
        .setStyle(TextInputStyle.Short)
        .setValue('!عقوبة')
        .setRequired(true);

      modal.addComponents(new ActionRowBuilder().addComponents(codeInput));
      return interaction.showModal(modal);
    }

    if (interaction.customId === 'setup_admin_target_role') {
      const session = setupSessions.get(`${guild.id}:${interaction.user.id}`) || { data: {} };
      session.data.targetRoleId = roleId;
      setupSessions.set(`${guild.id}:${interaction.user.id}`, session);

      const menu = new RoleSelectMenuBuilder()
        .setCustomId('setup_admin_warn1_role')
        .setPlaceholder('4/5 اختر رتبة التحذير الأول');

      return interaction.update({
        content: 'إعداد **لوحة الإدارة** — الخطوة 4/5: اختر رتبة التحذير الأول.',
        components: [new ActionRowBuilder().addComponents(menu)],
      });
    }

    if (interaction.customId === 'setup_admin_warn1_role') {
      const session = setupSessions.get(`${guild.id}:${interaction.user.id}`) || { data: {} };
      session.data.warn1RoleId = roleId;
      setupSessions.set(`${guild.id}:${interaction.user.id}`, session);

      const menu = new RoleSelectMenuBuilder()
        .setCustomId('setup_admin_warn2_role')
        .setPlaceholder('5/5 اختر رتبة التحذير الثاني');

      return interaction.update({
        content: 'إعداد **لوحة الإدارة** — الخطوة 5/5: اختر رتبة التحذير الثاني.',
        components: [new ActionRowBuilder().addComponents(menu)],
      });
    }

    if (interaction.customId === 'setup_admin_warn2_role') {
      const session = setupSessions.get(`${guild.id}:${interaction.user.id}`) || { data: {} };
      updateGuildConfig(guild.id, (cfg) => {
        cfg.adminPanel = {
          ...cfg.adminPanel,
          staffRoleId: session.data.staffRoleId,
          triggerCode: session.data.triggerCode,
          targetRoleId: session.data.targetRoleId,
          warn1RoleId: session.data.warn1RoleId,
          warn2RoleId: roleId,
        };
      });
      setupSessions.delete(`${guild.id}:${interaction.user.id}`);

      return interaction.update({
        content: `✅ تم حفظ إعدادات لوحة الإدارة بنجاح! الكود: \`${session.data.triggerCode}\``,
        components: [],
      });
    }
  }

  // --- Modals ---
  if (interaction.isModalSubmit()) {
    if (interaction.customId === 'modal_verify_content') {
      const session = setupSessions.get(`${guild.id}:${interaction.user.id}`) || { data: {} };
      session.data.message = interaction.fields.getTextInputValue('verify_message');
      const img = interaction.fields.getTextInputValue('verify_image')?.trim();
      session.data.imageUrl = img || null;
      setupSessions.set(`${guild.id}:${interaction.user.id}`, session);

      const menu = new RoleSelectMenuBuilder()
        .setCustomId('setup_verify_approve_role')
        .setPlaceholder('4/6 اختر رتبة القبول (تُمنح عند القبول)');

      return interaction.reply({
        content: 'إعداد **إثبات الهوية** — الخطوة 4/6: اختر الرتبة التي تُمنح عند قبول الطلب.',
        components: [new ActionRowBuilder().addComponents(menu)],
        flags: MessageFlags.Ephemeral,
      });
    }

    if (interaction.customId === 'modal_welcome_content') {
      const session = setupSessions.get(`${guild.id}:${interaction.user.id}`) || { data: {} };
      const messageText = interaction.fields.getTextInputValue('welcome_message');
      const imageUrl = interaction.fields.getTextInputValue('welcome_image')?.trim() || null;

      updateGuildConfig(guild.id, (cfg) => {
        cfg.welcome = {
          channelId: session.data.channelId,
          message: messageText,
          imageUrl,
        };
      });
      setupSessions.delete(`${guild.id}:${interaction.user.id}`);

      return interaction.reply({
        content: '✅ تم حفظ إعدادات الترحيب بنجاح!',
        flags: MessageFlags.Ephemeral,
      });
    }

    if (interaction.customId === 'modal_admin_code') {
      const session = setupSessions.get(`${guild.id}:${interaction.user.id}`) || { data: {} };
      session.data.triggerCode = interaction.fields.getTextInputValue('trigger_code').trim();
      setupSessions.set(`${guild.id}:${interaction.user.id}`, session);

      const menu = new RoleSelectMenuBuilder()
        .setCustomId('setup_admin_target_role')
        .setPlaceholder('3/5 اختر رتبة الأعضاء الذين يظهرون في القائمة');

      return interaction.reply({
        content: 'إعداد **لوحة الإدارة** — الخطوة 3/5: اختر رتبة الأعضاء المستهدفين في قائمة العقوبات.',
        components: [new ActionRowBuilder().addComponents(menu)],
        flags: MessageFlags.Ephemeral,
      });
    }

    if (interaction.customId === 'modal_verify_submit') {
      const cfg = getGuildConfig(guild.id);
      const reviewCh = guild.channels.cache.get(cfg.verification?.reviewChannelId);
      if (!reviewCh || !reviewCh.isTextBased()) {
        return interaction.reply({ content: '❌ قناة مراجعة الطلبات غير مضبوطة.', flags: MessageFlags.Ephemeral });
      }

      const fullName = interaction.fields.getTextInputValue('applicant_info');
      const embed = new EmbedBuilder()
        .setTitle('📩 طلب إثبات هوية جديد')
        .addFields(
          { name: 'المتقدم', value: `${interaction.user.tag} (<@${interaction.user.id}>)`, inline: false },
          { name: 'البيانات', value: fullName, inline: false }
        )
        .setColor(0xfee75c);

      const row = new ActionRowBuilder().addComponents(
        new ButtonBuilder()
          .setCustomId(`verify_approve_${interaction.user.id}`)
          .setLabel('قبول')
          .setStyle(ButtonStyle.Success),
        new ButtonBuilder()
          .setCustomId(`verify_reject_${interaction.user.id}`)
          .setLabel('رفض')
          .setStyle(ButtonStyle.Danger)
      );

      await reviewCh.send({ embeds: [embed], components: [row] });
      return interaction.reply({ content: '✅ تم إرسال طلبك للمراجعة بنجاح.', flags: MessageFlags.Ephemeral });
    }

    if (interaction.customId.startsWith('modal_verify_decision_reason_')) {
      const messageId = interaction.customId.replace('modal_verify_decision_reason_', '');
      const decisionKey = `${guild.id}:${messageId}`;
      const decision = pendingVerifyDecision.get(decisionKey);
      if (!decision || decision.reviewerId !== interaction.user.id) {
        return interaction.reply({ content: '❌ انتهت مهلة المراجعة أو تم التعامل مع الطلب.', flags: MessageFlags.Ephemeral });
      }

      const reason = interaction.fields.getTextInputValue('decision_reason').trim();
      const cfg = getGuildConfig(guild.id);
      const member = await guild.members.fetch(decision.targetUserId).catch(() => null);

      const roleId = decision.isApprove ? cfg.verification?.approveRoleId : cfg.verification?.rejectRoleId;
      if (member && roleId) {
        await member.roles.add(roleId, `إثبات هوية: ${reason}`).catch(() => {});
      }

      const reviewChannel = guild.channels.cache.get(decision.channelId);
      const targetMsg = reviewChannel?.isTextBased()
        ? await reviewChannel.messages.fetch(decision.messageId).catch(() => null)
        : null;

      if (targetMsg?.embeds?.[0]) {
        const updatedEmbed = EmbedBuilder.from(targetMsg.embeds[0])
          .setColor(decision.isApprove ? 0x57f287 : 0xed4245)
          .addFields(
            { name: 'القرار', value: decision.isApprove ? '✅ مقبول' : '❌ مرفوض', inline: true },
            { name: 'الإداري', value: `${interaction.user.tag} (<@${interaction.user.id}>)`, inline: true },
            { name: 'السبب', value: reason, inline: false }
          );

        await targetMsg.edit({ embeds: [updatedEmbed], components: [] }).catch(() => {});
      }

      pendingVerifyDecision.delete(decisionKey);
      return interaction.reply({
        content: `✅ تم تسجيل ${decision.isApprove ? 'القبول' : 'الرفض'} وتحديث الإمبيد.`,
        flags: MessageFlags.Ephemeral,
      });
    }

    if (interaction.customId === 'modal_mute_duration') {
      const pending = pendingAction.get(`${guild.id}:${interaction.user.id}`);
      if (!pending) return interaction.reply({ content: '❌ انتهت الجلسة، أعد المحاولة.', flags: MessageFlags.Ephemeral });

      const minutes = Number(interaction.fields.getTextInputValue('mute_minutes').trim());
      if (!Number.isFinite(minutes) || minutes <= 0 || minutes > 40320) {
        return interaction.reply({
          content: '❌ أدخل مدة صحيحة بالدقائق (الحد الأقصى 40320 دقيقة = 28 يومًا).',
          flags: MessageFlags.Ephemeral,
        });
      }

      const member = await guild.members.fetch(pending.targetUserId).catch(() => null);
      if (!member) return interaction.reply({ content: '❌ لم يتم العثور على العضو.', flags: MessageFlags.Ephemeral });

      await member.timeout(minutes * 60 * 1000, `كتم بواسطة ${interaction.user.tag}`).catch(() => null);
      await sendPunishmentLog(guild, {
        punishment: `كتم (${minutes} دقيقة)`,
        target: member.user,
        moderator: interaction.user,
      });

      pendingAction.delete(`${guild.id}:${interaction.user.id}`);
      return interaction.reply({
        content: `✅ تم كتم ${member.user.tag} لمدة ${minutes} دقيقة.`,
        flags: MessageFlags.Ephemeral,
      });
    }
  }

  // --- الأزرار العامة + أزرار لوحة الإدارة (Ephemeral) ---
  if (interaction.isButton()) {
    if (interaction.customId === 'verify_open_modal') {
      const modal = new ModalBuilder().setCustomId('modal_verify_submit').setTitle('نموذج إثبات الهوية');
      const input = new TextInputBuilder()
        .setCustomId('applicant_info')
        .setLabel('اكتب بياناتك أو سبب التقديم')
        .setStyle(TextInputStyle.Paragraph)
        .setRequired(true);
      modal.addComponents(new ActionRowBuilder().addComponents(input));
      return interaction.showModal(modal);
    }

    if (interaction.customId.startsWith('verify_approve_') || interaction.customId.startsWith('verify_reject_')) {
      const cfg = getGuildConfig(guild.id);
      const staffRoleId = cfg.verification?.staffRoleId;
      if (staffRoleId && !interaction.member.roles.cache.has(staffRoleId)) {
        return interaction.reply({ content: '❌ لا تملك رتبة مراجعة الطلبات.', flags: MessageFlags.Ephemeral });
      }

      const isApprove = interaction.customId.startsWith('verify_approve_');
      const targetUserId = interaction.customId.split('_').pop();
      const decisionKey = `${guild.id}:${interaction.message.id}`;

      pendingVerifyDecision.set(decisionKey, {
        reviewerId: interaction.user.id,
        isApprove,
        targetUserId,
        channelId: interaction.channelId,
        messageId: interaction.message.id,
      });

      const modal = new ModalBuilder()
        .setCustomId(`modal_verify_decision_reason_${interaction.message.id}`)
        .setTitle(isApprove ? 'سبب القبول' : 'سبب الرفض');

      const reasonInput = new TextInputBuilder()
        .setCustomId('decision_reason')
        .setLabel(isApprove ? 'اكتب سبب قبول الطلب' : 'اكتب سبب رفض الطلب')
        .setStyle(TextInputStyle.Paragraph)
        .setRequired(true);

      modal.addComponents(new ActionRowBuilder().addComponents(reasonInput));
      return interaction.showModal(modal);
    }

    if (interaction.customId.startsWith('adm_back_')) {
      const cfg = getGuildConfig(guild.id);
      return interaction.update({
        content: null,
        embeds: [buildMainAdminPanelEmbed(cfg, guild.id)],
        components: [buildMainAdminPanelRow(guild.id)],
      });
    }

    if (interaction.customId.startsWith('admp_prev_') || interaction.customId.startsWith('admp_next_')) {
      const isPrev = interaction.customId.startsWith('admp_prev_');
      const parts = interaction.customId.split('_');
      const action = `${parts[2]}_${parts[3]}`;
      const currentPage = Number(parts[5]) || 0;

      const cfg = getGuildConfig(guild.id);
      const members = await getCandidateMembers(guild, cfg, action);
      if (members.length === 0) {
        return interaction.update({
          content: '⚠️ لا يوجد أعضاء مطابقون في القائمة حالياً.',
          components: [
            new ActionRowBuilder().addComponents(
              new ButtonBuilder().setCustomId(`adm_back_${guild.id}`).setLabel('الرجوع للوحة كاملة').setStyle(ButtonStyle.Primary)
            ),
          ],
        });
      }

      const nextPage = isPrev ? currentPage - 1 : currentPage + 1;
      return interaction.update(buildPagedMemberComponents(members, cfg, guild.id, action, nextPage));
    }

    if (/^adm_(mute|warn|unmute|unwarn)_/.test(interaction.customId)) {
      const parts = interaction.customId.split('_');
      const action = `adm_${parts[1]}`;
      const cfg = getGuildConfig(guild.id);

      if (!cfg.adminPanel?.targetRoleId) {
        return interaction.reply({
          content: '❌ لم يتم تحديد رتبة الأعضاء المستهدفين في `/ادارة`.',
          flags: MessageFlags.Ephemeral,
        });
      }

      const members = await getCandidateMembers(guild, cfg, action);
      if (members.length === 0) {
        return interaction.reply({ content: '⚠️ لا يوجد أعضاء مطابقون في القائمة حالياً.', flags: MessageFlags.Ephemeral });
      }

      return interaction.update(buildPagedMemberComponents(members, cfg, guild.id, action, 0));
    }
  }

  // --- قوائم اختيار الأعضاء في لوحة الإدارة ---
  if (interaction.isStringSelectMenu() && interaction.customId.startsWith('admsel_')) {
    const parts = interaction.customId.split('_');
    const action = `adm_${parts[2]}`;
    const targetUserId = interaction.values[0];
    const member = await guild.members.fetch(targetUserId).catch(() => null);
    if (!member) {
      return interaction.reply({ content: '❌ لم يتم العثور على العضو.', flags: MessageFlags.Ephemeral });
    }

    if (action === 'adm_mute') {
      pendingAction.set(`${guild.id}:${interaction.user.id}`, { action, targetUserId });
      const modal = new ModalBuilder().setCustomId('modal_mute_duration').setTitle('تحديد مدة الكتم');
      const input = new TextInputBuilder()
        .setCustomId('mute_minutes')
        .setLabel('المدة بالدقائق (الحد الأقصى 40320 = 28 يوم)')
        .setStyle(TextInputStyle.Short)
        .setRequired(true);
      modal.addComponents(new ActionRowBuilder().addComponents(input));
      return interaction.showModal(modal);
    }

    const cfg = getGuildConfig(guild.id);

    if (action === 'adm_unmute') {
      await member.timeout(null, `فك الكتم بواسطة ${interaction.user.tag}`).catch(() => null);
      await sendPunishmentLog(guild, {
        punishment: 'إزالة الكتم',
        target: member.user,
        moderator: interaction.user,
      });
      return interaction.update({
        content: `✅ تم فك الكتم عن ${member.user.tag}.`,
        embeds: [buildMainAdminPanelEmbed(cfg, guild.id)],
        components: [buildMainAdminPanelRow(guild.id)],
      });
    }

    if (action === 'adm_warn') {
      const currentWarns = cfg.adminPanel.warnings?.[targetUserId] || 0;
      const nextWarns = currentWarns + 1;

      const updatedCfg = updateGuildConfig(guild.id, (c) => {
        c.adminPanel.warnings[targetUserId] = nextWarns;
      });

      if (nextWarns === 1 && cfg.adminPanel.warn1RoleId) {
        await member.roles.add(cfg.adminPanel.warn1RoleId).catch(() => {});
      } else if (nextWarns === 2 && cfg.adminPanel.warn2RoleId) {
        await member.roles.add(cfg.adminPanel.warn2RoleId).catch(() => {});
      } else if (nextWarns >= 3) {
        await member.kick('تجاوز الحد الأقصى للتحذيرات (التحذير الثالث)').catch(() => null);
        updateGuildConfig(guild.id, (c) => {
          delete c.adminPanel.warnings[targetUserId];
        });
      }

      await sendPunishmentLog(guild, {
        punishment: nextWarns >= 3 ? 'تحذير 3 (طرد تلقائي)' : `تحذير ${nextWarns}`,
        target: member.user,
        moderator: interaction.user,
      });

      return interaction.update({
        content:
          nextWarns >= 3
            ? `🔨 تم إعطاء ${member.user.tag} التحذير الثالث وطرده تلقائياً.`
            : `⚠️ تم إعطاء ${member.user.tag} تحذير رقم (${nextWarns}).`,
        embeds: [buildMainAdminPanelEmbed(updatedCfg, guild.id)],
        components: [buildMainAdminPanelRow(guild.id)],
      });
    }

    if (action === 'adm_unwarn') {
      const currentWarns = cfg.adminPanel.warnings?.[targetUserId] || 0;
      if (currentWarns <= 0) {
        return interaction.reply({ content: 'ℹ️ هذا العضو لا يملك تحذيرات.', flags: MessageFlags.Ephemeral });
      }

      const nextWarns = currentWarns - 1;
      const updatedCfg = updateGuildConfig(guild.id, (c) => {
        if (nextWarns === 0) delete c.adminPanel.warnings[targetUserId];
        else c.adminPanel.warnings[targetUserId] = nextWarns;
      });

      if (currentWarns === 2 && cfg.adminPanel.warn2RoleId) {
        await member.roles.remove(cfg.adminPanel.warn2RoleId).catch(() => {});
      } else if (currentWarns === 1 && cfg.adminPanel.warn1RoleId) {
        await member.roles.remove(cfg.adminPanel.warn1RoleId).catch(() => {});
      }

      await sendPunishmentLog(guild, {
        punishment: `إزالة تحذير (المتبقي: ${nextWarns})`,
        target: member.user,
        moderator: interaction.user,
      });

      return interaction.update({
        content: `✅ تمت إزالة تحذير واحد عن ${member.user.tag}. المتبقي: ${nextWarns}.`,
        embeds: [buildMainAdminPanelEmbed(updatedCfg, guild.id)],
        components: [buildMainAdminPanelRow(guild.id)],
      });
    }
  }
});

async function sendPunishmentLog(guild, { punishment, target, moderator }) {
  const cfg = getGuildConfig(guild.id);
  const logChId = cfg.logs?.punishmentsChannelId;
  if (!logChId) return;

  const channel = guild.channels.cache.get(logChId);
  if (!channel || !channel.isTextBased()) return;

  const embed = new EmbedBuilder()
    .setTitle('⚖️ سجل عقوبة إدارية')
    .addFields(
      { name: 'العقوبة', value: punishment, inline: true },
      { name: 'العضو', value: `${target.tag} (${target.id})`, inline: true },
      { name: 'الإداري المنفذ', value: `${moderator.tag} (${moderator.id})`, inline: false },
      { name: 'التاريخ', value: `<t:${Math.floor(Date.now() / 1000)}:F>`, inline: false }
    )
    .setColor(0xeb459e);

  await channel.send({ embeds: [embed] }).catch(() => {});
}

if (!process.env.DISCORD_TOKEN) {
  console.error('❌ Missing DISCORD_TOKEN in environment variables.');
  process.exit(1);
}

client.login(process.env.DISCORD_TOKEN);