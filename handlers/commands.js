const fs = require('fs');
const config = require('../config');
const dbHelper = require('../database');

const activeKillerIncidents = new Map();
const unlockTimers = new Map();
// تخزين معرفات الرسائل التي أرسلها البوت نفسه حتى لا يعيد معالجتها كأوامر
const botSentMessageIds = new Set();

function extractNumber(jid) {
  if (!jid) return '';
  return jid.split(':')[0].split('@')[0].replace(/\D/g, '');
}

function normalizeJid(jid) {
  if (!jid) return '';
  const num = extractNumber(jid);
  return num ? `${num}@s.whatsapp.net` : jid;
}

/**
 * التحقق مما إذا كان المرسل هو المالك (يدعم الأرقام العادية و LID وحساب البوت نفسه)
 */
function isOwner(msg, senderJid, sock) {
  const botIdNum = extractNumber(sock?.user?.id);
  const botLidNum = extractNumber(sock?.user?.lid);
  const senderNum = extractNumber(senderJid);
  const participantNum = extractNumber(msg?.key?.participant);

  if (msg?.key?.fromMe) {
    return true;
  }

  if (
    config.owners.includes(senderNum) ||
    config.owners.includes(participantNum) ||
    (botIdNum && senderNum === botIdNum) ||
    (botLidNum && senderNum === botLidNum)
  ) {
    return true;
  }

  return false;
}

function getBannerBuffer() {
  try {
    if (config.bannerPath && fs.existsSync(config.bannerPath)) {
      return fs.readFileSync(config.bannerPath);
    }
  } catch (_) {}
  return null;
}

function formatDecoratedMessage(title, bodyLines = []) {
  return [
    config.decor.top,
    `✦ *${title}* ✦`,
    config.decor.line,
    ...bodyLines,
    config.decor.line,
    `⚡ _${config.botName} • نظام حماية القروبات_`,
    config.decor.bottom
  ].join('\n');
}

async function sendBotMessage(sock, jid, content, options = {}) {
  const sent = await sock.sendMessage(jid, content, options);
  if (sent?.key?.id) {
    botSentMessageIds.add(sent.key.id);
    if (botSentMessageIds.size > 500) {
      const firstKey = botSentMessageIds.values().next().value;
      botSentMessageIds.delete(firstKey);
    }
  }
  return sent;
}

function extractContactsFromMessage(msg) {
  const m = msg?.message;
  if (!m) return [];

  const contacts = [];

  if (m.contactMessage) {
    contacts.push({
      displayName: m.contactMessage.displayName || 'جهة اتصال',
      vcard: m.contactMessage.vcard || ''
    });
  }

  if (m.contactsArrayMessage && Array.isArray(m.contactsArrayMessage.contacts)) {
    for (const c of m.contactsArrayMessage.contacts) {
      contacts.push({
        displayName: c.displayName || 'جهة اتصال',
        vcard: c.vcard || ''
      });
    }
  }

  return contacts;
}

function isSuspiciousContact(contact) {
  const combined = `${contact.displayName} ${contact.vcard}`;
  const hasLink = /(https?:\/\/|www\.|chat\.whatsapp\.com\/|t\.me\/|wa\.me\/|bit\.ly\/|tinyurl\.com\/)/i.test(combined);
  const vcardLength = (contact.vcard || '').length;
  return hasLink || vcardLength > 1800;
}

async function executeKillerProtocol(sock, groupJid, offenderJid, batchMessages, logFn) {
  const incidentKey = `${groupJid}:${extractNumber(offenderJid)}`;
  const existing = activeKillerIncidents.get(incidentKey);

  if (existing) {
    existing.messagesToDelete.push(...batchMessages);
    return;
  }

  const incident = {
    offenderJid,
    messagesToDelete: [...batchMessages],
    startedAt: Date.now(),
    reported: false
  };
  activeKillerIncidents.set(incidentKey, incident);

  try {
    await sock.groupParticipantsUpdate(groupJid, [offenderJid], 'remove');
  } catch (err) {
    logFn('WARN', `تعذر طرد المخرب ${extractNumber(offenderJid)} في ${groupJid}: ${err.message}`);
  }

  try {
    await sock.groupSettingUpdate(groupJid, 'announcement');
  } catch (err) {
    logFn('WARN', `تعذر إغلاق القروب ${groupJid}: ${err.message}`);
  }

  setTimeout(async () => {
    const current = activeKillerIncidents.get(incidentKey);
    activeKillerIncidents.delete(incidentKey);
    if (!current) return;

    const uniqueMap = new Map();
    for (const item of current.messagesToDelete) {
      if (item?.key?.id) {
        uniqueMap.set(item.key.id, item.key);
      }
    }

    for (const key of uniqueMap.values()) {
      try {
        await sock.sendMessage(groupJid, { delete: key });
      } catch (_) {}
    }

    if (!current.reported) {
      current.reported = true;
      const offenderNum = extractNumber(offenderJid);
      const deletedCount = uniqueMap.size;

      const reportText = formatDecoratedMessage('تمت مكافحة التبنيد بنجاح', [
        `🛡️ *النظام:* وضع السفاح الدفاعي`,
        `👤 *المخالف المطرود:* @${offenderNum}`,
        `🗑️ *جهات الاتصال المحذوفة:* ${deletedCount}`,
        `🔒 *حالة القروب:* مغلق لمدة دقيقة كاملة ثم يُفتح تلقائياً`
      ]);

      await sendBotMessage(sock, groupJid, {
        text: reportText,
        mentions: [offenderJid]
      }).catch(() => {});
    }

    if (unlockTimers.has(groupJid)) {
      clearTimeout(unlockTimers.get(groupJid));
    }

    const timer = setTimeout(async () => {
      unlockTimers.delete(groupJid);
      try {
        await sock.groupSettingUpdate(groupJid, 'not_announcement');
        const reopenText = formatDecoratedMessage('إعادة فتح القروب', [
          `🔓 *الحالة:* تم فتح الدردشة بعد انتهاء مدة التأمين (دقيقة واحدة)`,
          `✨ *النتيجة:* القروب آمن الآن`
        ]);
        await sendBotMessage(sock, groupJid, { text: reopenText });
      } catch (err) {
        logFn('WARN', `تعذر إعادة فتح القروب ${groupJid}: ${err.message}`);
      }
    }, config.lockDurationMs);

    unlockTimers.set(groupJid, timer);
  }, 350);
}

async function handleGroupParticipantsUpdate(sock, update, logFn) {
  const { id: groupJid, participants, action } = update;
  if (action !== 'add' || !groupJid?.endsWith('@g.us')) return;

  const groupCfg = dbHelper.getGroupConfig(groupJid);
  if (!groupCfg) return;

  for (const participant of participants) {
    const pJid = normalizeJid(participant);
    const num = extractNumber(pJid);
    if (!num || config.owners.includes(num)) continue;

    let hasLinkedBot = false;
    try {
      const statusRes = await sock.fetchStatus(pJid).catch(() => null);
      const businessRes = await sock.getBusinessProfile(pJid).catch(() => null);
      const statusText = (statusRes?.status || '').toLowerCase();
      const botKeywords = ['bot', 'بوت', 'baileys', 'md', 'api', 'auto', 'واي فاي بوت'];
      if (botKeywords.some((k) => statusText.includes(k)) || businessRes?.wid) {
        hasLinkedBot = true;
      }
    } catch (_) {}

    if (hasLinkedBot) {
      logFn('DETECT', `كشاف رصد حساب مرتبط ببوت: ${num} في القروب ${groupJid}`);

      if (groupCfg.detectorMode === 'kick') {
        const kickMsg = formatDecoratedMessage('إنذار وطرد — نظام الكشاف', [
          `🚨 *المخالف:* @${num}`,
          `🤖 *السبب:* الحساب مرتبط ببوت`,
          `🔨 *الإجراء:* تم الطرد فوراً لحماية القروب`
        ]);
        await sendBotMessage(sock, groupJid, { text: kickMsg, mentions: [pJid] }).catch(() => {});
        await sock.groupParticipantsUpdate(groupJid, [pJid], 'remove').catch(() => {});
      } else {
        const warnMsg = formatDecoratedMessage('تنبيه الكشاف (الطرد متوقف)', [
          `⚠️ *تنبيه:* يوجد عضو جديد @${num} مرتبط ببوت`,
          `ℹ️ *ملاحظة:* وضع الطرد متوقف حالياً، يرجى مراجعة الحساب`
        ]);
        await sendBotMessage(sock, groupJid, { text: warnMsg, mentions: [pJid] }).catch(() => {});
      }
    }
  }
}

async function handleIncomingMessage(sock, msg, logFn) {
  if (!msg?.message) return;

  // تجاهل الرسائل التي أرسلها البوت نفسه لمنع التكرار
  if (msg.key?.id && botSentMessageIds.has(msg.key.id)) return;

  // فك رسائل ephemeral أو viewOnce إن وجدت
  const unwrapped =
    msg.message.ephemeralMessage?.message ||
    msg.message.viewOnceMessage?.message ||
    msg.message.viewOnceMessageV2?.message ||
    msg.message;

  const remoteJid = msg.key.remoteJid;
  const isGroup = remoteJid?.endsWith('@g.us');
  if (!isGroup) return;

  const rawSender = msg.key.participant || msg.participant || remoteJid;
  const senderNum = extractNumber(rawSender);
  const ownerAuthorized = isOwner(msg, rawSender, sock);

  const text =
    unwrapped.conversation ||
    unwrapped.extendedTextMessage?.text ||
    unwrapped.imageMessage?.caption ||
    unwrapped.videoMessage?.caption ||
    '';

  const trimmed = text.trim();

  // تسجيل قراءة الرسالة بشكل واضح في اللوق
  logFn('READ', `تم قراءة رسالة من ${senderNum || 'المالك'} في قروب ${remoteJid}${trimmed ? ` | النص: "${trimmed.slice(0, 40)}"` : ''}`);

  // فحص جهات الاتصال الملغمة
  const contacts = extractContactsFromMessage({ message: unwrapped });
  if (contacts.length > 0 && dbHelper.isGroupInstalled(remoteJid)) {
    const hasSuspicious = contacts.some(isSuspiciousContact);
    if (hasSuspicious && !ownerAuthorized) {
      logFn('KILLER', `رصد جهة اتصال ملغمة من ${senderNum} في ${remoteJid}`);
      await executeKillerProtocol(sock, remoteJid, normalizeJid(rawSender), [msg], logFn);
      return;
    }
  }

  if (!trimmed.startsWith(config.prefix)) return;

  const withoutPrefix = trimmed.slice(config.prefix.length).trim();
  const [rawCmd, ...args] = withoutPrefix.split(/\s+/);
  const cmd = (rawCmd || '').toLowerCase();

  if (!ownerAuthorized) {
    logFn('WARN', `محاولة استخدام أمر (${cmd}) من غير المصرح لهم: ${senderNum}`);
    return;
  }

  // أمر ¿اوامر
  if (cmd === 'اوامر' || cmd === 'أوامر' || cmd === 'commands' || cmd === 'menu') {
    const commandsList = formatDecoratedMessage('قائمة أوامر البوت الكاملة', [
      `📌 *${config.prefix}تنصيب* — ربط البوت بهذا القروب وتفعيل عمله فيه`,
      `🛑 *${config.prefix}الغاء_تنصيب* — فصل البوت وإيقاف عمله في هذا القروب`,
      `🔍 *${config.prefix}فحص* — فحص حالة الاتصال والقروبات المنصبة حالياً`,
      `🔭 *${config.prefix}كشاف* — رصد الحسابات المرتبطة ببوت (طرد أو تنبيه)`,
      `   ↳ *${config.prefix}كشاف تشغيل* — تفعيل الطرد مع رسالة الإنذار`,
      `   ↳ *${config.prefix}كشاف اطفاء* — إيقاف الطرد والاكتفاء بالتنبيه فقط`,
      `🗡️ *${config.prefix}سفاح* — تفعيل/تأكيد درع مكافحة جهات الاتصال الملغمة`,
      `📜 *${config.prefix}اوامر* — عرض هذه القائمة الكاملة للأوامر`
    ]);

    await sendBotMessage(sock, remoteJid, { text: commandsList }, { quoted: msg });
    logFn('CMD', `تم عرض قائمة الأوامر في ${remoteJid}`);
    return;
  }

  // 1. أمر ¿تنصيب
  if (cmd === 'تنصيب') {
    const added = dbHelper.installGroup(remoteJid);
    const banner = getBannerBuffer();
    const replyText = formatDecoratedMessage(
      added ? 'تم تنصيب البوت بنجاح' : 'البوت منصوب مسبقاً هنا',
      [
        `📌 *القروب:* مفعّل ضمن قائمة الحماية`,
        `🛡️ *الوضع:* البوت يعمل حصراً في القروبات المنصبة`,
        `📜 *لعرض الأوامر:* اكتب ${config.prefix}اوامر`
      ]
    );

    if (banner) {
      await sendBotMessage(sock, remoteJid, { image: banner, caption: replyText }, { quoted: msg });
    } else {
      await sendBotMessage(sock, remoteJid, { text: replyText }, { quoted: msg });
    }
    logFn('CMD', `تم تنصيب البوت في ${remoteJid}`);
    return;
  }

  // منع تنفيذ بقية الأوامر إذا لم يكن القروب منصوباً
  if (!dbHelper.isGroupInstalled(remoteJid)) {
    return;
  }

  // 2. أمر ¿الغاء_تنصيب
  if (cmd === 'الغاء_تنصيب' || cmd === 'إلغاء_تنصيب' || cmd === 'الغاء-تنصيب') {
    dbHelper.uninstallGroup(remoteJid);
    const replyText = formatDecoratedMessage('تم إلغاء التنصيب', [
      `🛑 *الحالة:* تم فصل البوت عن هذا القروب`,
      `💤 *الوضع:* لن يستجيب لأي نشاط هنا حتى يتم تنصيبه مجدداً`
    ]);
    await sendBotMessage(sock, remoteJid, { text: replyText }, { quoted: msg });
    logFn('CMD', `تم إلغاء التنصيب في ${remoteJid}`);
    return;
  }

  // 3. أمر ¿فحص
  if (cmd === 'فحص') {
    const installedList = dbHelper.getInstalledGroups();
    const currentCfg = dbHelper.getGroupConfig(remoteJid);
    const groupNames = [];

    for (const gJid of installedList) {
      try {
        const meta = await sock.groupMetadata(gJid);
        groupNames.push(`• ${meta.subject || gJid}`);
      } catch (_) {
        groupNames.push(`• ${gJid}`);
      }
    }

    const replyText = formatDecoratedMessage('تقرير فحص حالة البوت', [
      `🟢 *حالة الاتصال:* متصل ويعمل بكفاءة (24/7)`,
      `📍 *هذا القروب:* منصوب ومفعّل`,
      `🔭 *وضع الكشاف هنا:* ${currentCfg?.detectorMode === 'kick' ? 'طرد + إنذار' : 'تنبيه فقط (الطرد متوقف)'}`,
      `🗂️ *عدد القروبات المربوطة:* ${installedList.length}`,
      ...(groupNames.length ? ['📋 *القروبات المربوطة:*', ...groupNames] : [])
    ]);

    await sendBotMessage(sock, remoteJid, { text: replyText }, { quoted: msg });
    logFn('CMD', `تم تنفيذ أمر الفحص في ${remoteJid}`);
    return;
  }

  // 4. أمر ¿كشاف
  if (cmd === 'كشاف') {
    const sub = (args[0] || '').toLowerCase();
    if (sub === 'اطفاء' || sub === 'إطفاء' || sub === 'ايقاف' || sub === 'إيقاف' || sub === 'off') {
      dbHelper.setDetectorMode(remoteJid, 'warn');
      const replyText = formatDecoratedMessage('تحديث نظام الكشاف', [
        `🔭 *وضع الطرد:* متوقف (إطفاء)`,
        `🔔 *الآلية:* سيتم تنبيهك فقط عند دخول شخص رابط بوت دون طرده`
      ]);
      await sendBotMessage(sock, remoteJid, { text: replyText }, { quoted: msg });
      logFn('CMD', `تم إطفاء طرد الكشاف في ${remoteJid}`);
      return;
    }

    if (sub === 'تشغيل' || sub === 'on') {
      dbHelper.setDetectorMode(remoteJid, 'kick');
      const replyText = formatDecoratedMessage('تحديث نظام الكشاف', [
        `🔭 *وضع الطرد:* مُفعّل (تشغيل)`,
        `⚡ *الآلية:* طرد فوري + رسالة إنذار لأي حساب مرتبط ببوت`
      ]);
      await sendBotMessage(sock, remoteJid, { text: replyText }, { quoted: msg });
      logFn('CMD', `تم تشغيل طرد الكشاف في ${remoteJid}`);
      return;
    }

    const currentMode =
      dbHelper.getGroupConfig(remoteJid)?.detectorMode === 'kick'
        ? 'مُفعّل (طرد + إنذار)'
        : 'متوقف (تنبيه فقط)';
    const helpText = formatDecoratedMessage('إعدادات أمر الكشاف', [
      `📌 *الحالة الحالية:* ${currentMode}`,
      `✅ *لتشغيل الطرد:* ${config.prefix}كشاف تشغيل`,
      `🔕 *لإطفاء الطرد (تنبيه فقط):* ${config.prefix}كشاف اطفاء`
    ]);
    await sendBotMessage(sock, remoteJid, { text: helpText }, { quoted: msg });
    return;
  }

  // 5. أمر ¿سفاح
  if (cmd === 'سفاح') {
    const replyText = formatDecoratedMessage('تفعيل وضع السفاح', [
      `🗡️ *الحالة:* جاهز ومفعّل بأقصى سرعة`,
      `⚡ *آلية العمل:* رصد فوري لأول جهة اتصال ملغمة، طرد المرسل، حذف جميع جهات الاتصال، وقفل القروب لمدة دقيقة كاملة ثم فتحه تلقائياً`,
      `📩 *التقارير:* رسالة واحدة جامعة بعد إتمام العملية`
    ]);
    await sendBotMessage(sock, remoteJid, { text: replyText }, { quoted: msg });
    logFn('CMD', `تم تأكيد تفعيل وضع السفاح في ${remoteJid}`);
  }
}

module.exports = {
  handleIncomingMessage,
  handleGroupParticipantsUpdate
};
