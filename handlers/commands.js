const fs = require('fs');
const config = require('../config');
const dbHelper = require('../database');

// تتبع الحوادث النشطة لمنع تكرار رسالة التقرير عند وصول عدة جهات اتصال بنفس اللحظة
const activeKillerIncidents = new Map();
// تتبع مؤقتات فتح القروب حتى لا تتعارض
const unlockTimers = new Map();

function normalizeJid(jid) {
  if (!jid) return '';
  return jid.split(':')[0].split('@')[0] + '@s.whatsapp.net';
}

function extractNumber(jid) {
  if (!jid) return '';
  return jid.split(':')[0].split('@')[0].replace(/\D/g, '');
}

function isOwner(senderJid) {
  const num = extractNumber(senderJid);
  return config.owners.includes(num);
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

/**
 * استخراج جميع جهات الاتصال (فردية أو متعددة) من الرسالة إن وجدت
 */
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

/**
 * التحقق من أن الرسالة تحتوي على جهة اتصال ملغمة (بها روابط أو نصوص خطيرة أو مكررة)
 */
function isSuspiciousContact(contact) {
  const combined = `${contact.displayName} ${contact.vcard}`;
  const hasLink = /(https?:\/\/|www\.|chat\.whatsapp\.com\/|t\.me\/|wa\.me\/|bit\.ly\/|tinyurl\.com\/)/i.test(combined);
  const vcardLength = (contact.vcard || '').length;
  // نعتبر جهة الاتصال ملغمة إذا احتوت على رابط أو vCard ضخمة/مشبوهة
  return hasLink || vcardLength > 1800;
}

/**
 * تنفيذ بروتوكول "سفاح" بسرعة قصوى وبإرسال تقرير واحد فقط
 */
async function executeKillerProtocol(sock, groupJid, offenderJid, batchMessages, logFn) {
  const incidentKey = `${groupJid}:${extractNumber(offenderJid)}`;
  const existing = activeKillerIncidents.get(incidentKey);

  // إضافة الرسالة الجديدة إلى قائمة الحذف في هذه الحادثة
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

  // 1. استجابة فورية من أول جهة اتصال: طرد المرسل + قفل القروب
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

  // منح مهلة قصيرة جداً (350ms) لتجميع أي جهات اتصال أخرى أُرسلت في نفس الدفعة وحذفها جميعاً
  setTimeout(async () => {
    const current = activeKillerIncidents.get(incidentKey);
    activeKillerIncidents.delete(incidentKey);
    if (!current) return;

    // إزالة التكرارات حسب معرف الرسالة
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

    // إرسال رسالة المكافحة مرة واحدة فقط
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

      try {
        await sock.sendMessage(groupJid, {
          text: reportText,
          mentions: [offenderJid]
        });
      } catch (_) {}
    }

    // جدولة فتح القروب بعد دقيقة كاملة من لحظة القفل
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
        await sock.sendMessage(groupJid, { text: reopenText });
      } catch (err) {
        logFn('WARN', `تعذر إعادة فتح القروب ${groupJid}: ${err.message}`);
      }
    }, config.lockDurationMs);

    unlockTimers.set(groupJid, timer);
  }, 350);
}

/**
 * مراقبة الأعضاء الجدد لأمر "كشاف"
 */
async function handleGroupParticipantsUpdate(sock, update, logFn) {
  const { id: groupJid, participants, action } = update;
  if (action !== 'add' || !groupJid?.endsWith('@g.us')) return;

  const groupCfg = dbHelper.getGroupConfig(groupJid);
  if (!groupCfg) return; // يعمل فقط في القروبات المنصبة

  for (const participant of participants) {
    const pJid = normalizeJid(participant);
    const num = extractNumber(pJid);
    if (!num || config.owners.includes(num)) continue;

    // فحص ما إذا كان الحساب مرتبطاً ببوت عبر التحقق من وجود/حالة الجهاز أو معرف البوت
    let hasLinkedBot = false;
    try {
      const statusRes = await sock.fetchStatus(pJid).catch(() => null);
      const businessRes = await sock.getBusinessProfile(pJid).catch(() => null);
      // التحقق من الأجهزة المرتبطة إن توفرت عبر onWhatsApp أو بيانات الحضور
      const [waInfo] = await sock.onWhatsApp(num).catch(() => []);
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
        await sock.sendMessage(groupJid, { text: kickMsg, mentions: [pJid] }).catch(() => {});
        await sock.groupParticipantsUpdate(groupJid, [pJid], 'remove').catch(() => {});
      } else {
        // وضع التنبيه فقط عند إطفاء الطرد
        const warnMsg = formatDecoratedMessage('تنبيه الكشاف (الطرد متوقف)', [
          `⚠️ *تنبيه:* يوجد عضو جديد @${num} مرتبط ببوت`,
          `ℹ️ *ملاحظة:* وضع الطرد متوقف حالياً، يرجى مراجعة الحساب`
        ]);
        await sock.sendMessage(groupJid, { text: warnMsg, mentions: [pJid] }).catch(() => {});
      }
    }
  }
}

/**
 * معالجة الرسائل الواردة والأوامر
 */
async function handleIncomingMessage(sock, msg, logFn) {
  if (!msg?.message || msg.key?.fromMe) return;

  const remoteJid = msg.key.remoteJid;
  const isGroup = remoteJid?.endsWith('@g.us');
  if (!isGroup) return; // البوت مخصص للقروبات

  const senderJid = normalizeJid(msg.key.participant || remoteJid);
  const senderNum = extractNumber(senderJid);

  const text =
    msg.message.conversation ||
    msg.message.extendedTextMessage?.text ||
    msg.message.imageMessage?.caption ||
    msg.message.videoMessage?.caption ||
    '';

  const trimmed = text.trim();

  // تسجيل قراءة الرسالة بشكل منظم في اللوق
  logFn('READ', `تم قراءة رسالة من ${senderNum} في قروب ${remoteJid}`);

  // التحقق أولاً من جهات الاتصال إذا كان القروب منصباً
  const contacts = extractContactsFromMessage(msg);
  if (contacts.length > 0 && dbHelper.isGroupInstalled(remoteJid)) {
    const hasSuspicious = contacts.some(isSuspiciousContact);
    if (hasSuspicious && !isOwner(senderJid)) {
      logFn('KILLER', `رصد جهة اتصال ملغمة من ${senderNum} في ${remoteJid}`);
      await executeKillerProtocol(sock, remoteJid, senderJid, [msg], logFn);
      return;
    }
  }

  // التحقق من وجود بادئة الأمر
  if (!trimmed.startsWith(config.prefix)) return;

  const withoutPrefix = trimmed.slice(config.prefix.length).trim();
  const [rawCmd, ...args] = withoutPrefix.split(/\s+/);
  const cmd = (rawCmd || '').toLowerCase();

  // السماح فقط للمالك/المشرف المعتمد بتنفيذ الأوامر
  if (!isOwner(senderJid)) return;

  // 1. أمر ¿تنصيب
  if (cmd === 'تنصيب') {
    const added = dbHelper.installGroup(remoteJid);
    const banner = getBannerBuffer();
    const replyText = formatDecoratedMessage(
      added ? 'تم تنصيب البوت بنجاح' : 'البوت منصوب مسبقاً هنا',
      [
        `📌 *القروب:* مفعّل ضمن قائمة الحماية`,
        `🛡️ *الوضع:* البوت يعمل حصراً في القروبات المنصبة`,
        `⚙️ *الأوامر:* ¿فحص • ¿كشاف • ¿سفاح • ¿الغاء_تنصيب`
      ]
    );

    if (banner) {
      await sock.sendMessage(remoteJid, { image: banner, caption: replyText }, { quoted: msg });
    } else {
      await sock.sendMessage(remoteJid, { text: replyText }, { quoted: msg });
    }
    logFn('CMD', `تم تنصيب البوت في ${remoteJid} بواسطة ${senderNum}`);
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
    await sock.sendMessage(remoteJid, { text: replyText }, { quoted: msg });
    logFn('CMD', `تم إلغاء التنصيب في ${remoteJid} بواسطة ${senderNum}`);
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

    await sock.sendMessage(remoteJid, { text: replyText }, { quoted: msg });
    logFn('CMD', `تم تنفيذ أمر الفحص في ${remoteJid}`);
    return;
  }

  // 4. أمر ¿كشاف (تشغيل / إطفاء الطرد)
  if (cmd === 'كشاف') {
    const sub = (args[0] || '').toLowerCase();
    if (sub === 'اطفاء' || sub === 'إطفاء' || sub === 'ايقاف' || sub === 'إيقاف' || sub === 'off') {
      dbHelper.setDetectorMode(remoteJid, 'warn');
      const replyText = formatDecoratedMessage('تحديث نظام الكشاف', [
        `🔭 *وضع الطرد:* متوقف (إطفاء)`,
        `🔔 *الآلية:* سيتم تنبيهك فقط عند دخول شخص رابط بوت دون طرده`
      ]);
      await sock.sendMessage(remoteJid, { text: replyText }, { quoted: msg });
      logFn('CMD', `تم إطفاء طرد الكشاف في ${remoteJid}`);
      return;
    }

    if (sub === 'تشغيل' || sub === 'on') {
      dbHelper.setDetectorMode(remoteJid, 'kick');
      const replyText = formatDecoratedMessage('تحديث نظام الكشاف', [
        `🔭 *وضع الطرد:* مُفعّل (تشغيل)`,
        `⚡ *الآلية:* طرد فوري + رسالة إنذار لأي حساب مرتبط ببوت`
      ]);
      await sock.sendMessage(remoteJid, { text: replyText }, { quoted: msg });
      logFn('CMD', `تم تشغيل طرد الكشاف في ${remoteJid}`);
      return;
    }

    const currentMode = dbHelper.getGroupConfig(remoteJid)?.detectorMode === 'kick' ? 'مُفعّل (طرد + إنذار)' : 'متوقف (تنبيه فقط)';
    const helpText = formatDecoratedMessage('إعدادات أمر الكشاف', [
      `📌 *الحالة الحالية:* ${currentMode}`,
      `✅ *لتشغيل الطرد:* ${config.prefix}كشاف تشغيل`,
      `🔕 *لإطفاء الطرد (تنبيه فقط):* ${config.prefix}كشاف اطفاء`
    ]);
    await sock.sendMessage(remoteJid, { text: helpText }, { quoted: msg });
    return;
  }

  // 5. أمر ¿سفاح
  if (cmd === 'سفاح') {
    const replyText = formatDecoratedMessage('تفعيل وضع السفاح', [
      `🗡️ *الحالة:* جاهز ومفعّل بأقصى سرعة`,
      `⚡ *آلية العمل:* رصد فوري لأول جهة اتصال ملغمة، طرد المرسل، حذف جميع جهات الاتصال، وقفل القروب لمدة دقيقة كاملة ثم فتحه تلقائياً`,
      `📩 *التقارير:* رسالة واحدة جامعة بعد إتمام العملية`
    ]);
    await sock.sendMessage(remoteJid, { text: replyText }, { quoted: msg });
    logFn('CMD', `تم تأكيد تفعيل وضع السفاح في ${remoteJid}`);
  }
}

module.exports = {
  handleIncomingMessage,
  handleGroupParticipantsUpdate
};
