const fs = require('fs');
const config = require('../config');
const dbHelper = require('../database');

// تخزين الحوادث لتجنب تكرار رسالة التقرير عند إرسال عدة جهات اتصال في نفس اللحظة
const killerIncidents = new Map();
const unlockTimers = new Map();
const botSentMessageIds = new Set();

function extractNumber(jid) {
  if (!jid) return '';
  return String(jid).split(':')[0].split('@')[0].replace(/\D/g, '');
}

function normalizeJid(jid) {
  if (!jid) return '';
  if (String(jid).endsWith('@lid')) return String(jid).split(':')[0];
  const num = extractNumber(jid);
  return num ? `${num}@s.whatsapp.net` : String(jid);
}

function isOwner(msg, senderJid, sock) {
  if (msg?.key?.fromMe) return true;

  const botIdNum = extractNumber(sock?.user?.id);
  const botLidNum = extractNumber(sock?.user?.lid);
  const senderNum = extractNumber(senderJid);
  const participantNum = extractNumber(msg?.key?.participant);

  return (
    config.owners.includes(senderNum) ||
    config.owners.includes(participantNum) ||
    (botIdNum && senderNum === botIdNum) ||
    (botLidNum && senderNum === botLidNum)
  );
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

function sendBotMessage(sock, jid, content, options = {}) {
  return sock.sendMessage(jid, content, options).then((sent) => {
    if (sent?.key?.id) {
      botSentMessageIds.add(sent.key.id);
      if (botSentMessageIds.size > 400) {
        const firstKey = botSentMessageIds.values().next().value;
        botSentMessageIds.delete(firstKey);
      }
    }
    return sent;
  });
}

function extractContactsFromMessage(msg) {
  const m = msg?.message;
  if (!m) return [];

  const contacts = [];
  if (m.contactMessage) {
    contacts.push(m.contactMessage);
  }
  if (Array.isArray(m.contactsArrayMessage?.contacts)) {
    contacts.push(...m.contactsArrayMessage.contacts);
  }
  return contacts;
}

/**
 * فحص سريع لاكتشاف ما إذا كان الحساب مرتبطاً ببوت أو يظهر عليه مؤشرات حساب بوت/جهاز مرتبط
 */
async function checkIfLinkedBot(sock, targetJid, rawParticipant) {
  const num = extractNumber(targetJid);
  if (!num) return false;

  const isLid = String(rawParticipant || targetJid).endsWith('@lid');
  let score = isLid ? 1 : 0;

  try {
    const [waResult, statusResult, bizResult] = await Promise.all([
      sock.onWhatsApp(num).catch(() => []),
      sock.fetchStatus(normalizeJid(targetJid)).catch(() => null),
      sock.getBusinessProfile(normalizeJid(targetJid)).catch(() => null)
    ]);

    const waInfo = Array.isArray(waResult) ? waResult[0] : null;
    if (waInfo?.lid && String(waInfo.lid).endsWith('@lid')) {
      score += 1;
    }

    const statusText = String(statusResult?.status || '').toLowerCase();
    const botPatterns = [
      /\bbot\b/i,
      /بوت/,
      /baileys/i,
      /\bmd\b/i,
      /\bapi\b/i,
      /auto\s*reply/i,
      /واي\s*فاي\s*بوت/,
      /termux/i,
      /hosting/i
    ];

    if (botPatterns.some((rx) => rx.test(statusText))) {
      score += 2;
    }

    if (bizResult?.wid) {
      score += 1;
    }
  } catch (_) {}

  return score >= 2;
}

/**
 * معالجة طلب الانضمام (Request) إلى القروب
 */
async function handleGroupJoinRequest(sock, requestEvent, logFn) {
  const groupJid = requestEvent?.id || requestEvent?.jid;
  const participant = requestEvent?.participant;
  if (!groupJid?.endsWith('@g.us') || !participant) return;

  const groupCfg = dbHelper.getGroupConfig(groupJid);
  if (!groupCfg) return;

  const targetJid = normalizeJid(participant);
  const num = extractNumber(targetJid);
  if (!num || config.owners.includes(num)) return;

  const suspiciousBot = await checkIfLinkedBot(sock, targetJid, participant);
  if (!suspiciousBot) return;

  logFn('DETECT', `كشاف رصد طلب انضمام (Request) لحساب مرتبط ببوت: ${num} في ${groupJid}`);

  if (groupCfg.detectorMode === 'kick') {
    // رفض طلب الانضمام فوراً إن أمكن وإرسال إنذار
    if (typeof sock.groupRequestParticipantsUpdate === 'function') {
      await sock.groupRequestParticipantsUpdate(groupJid, [participant], 'reject').catch(() => {});
    }
    const msgText = formatDecoratedMessage('إنذار ريكويست بوت — نظام الكشاف', [
      `🚨 *الرقم:* @${num}`,
      `🤖 *السبب:* طلب انضمام من حساب مرتبط ببوت`,
      `⛔ *الإجراء:* تم رفض الطلب وإنذار القروب`
    ]);
    await sendBotMessage(sock, groupJid, { text: msgText, mentions: [targetJid] }).catch(() => {});
  } else {
    const warnText = formatDecoratedMessage('تنبيه ريكويست بوت (الطرد متوقف)', [
      `⚠️ *تنبيه:* يوجد طلب انضمام من رقم @${num} مرتبط ببوت`,
      `ℹ️ *الحالة:* وضع الطرد متوقف حالياً، القرار بيدك عند القبول`
    ]);
    await sendBotMessage(sock, groupJid, { text: warnText, mentions: [targetJid] }).catch(() => {});
  }
}

/**
 * مراقبة دخول الأعضاء (خصوصاً بعد قبول الريكويست)
 */
async function handleGroupParticipantsUpdate(sock, update, logFn) {
  const { id: groupJid, participants, action } = update || {};
  if (action !== 'add' || !groupJid?.endsWith('@g.us') || !Array.isArray(participants)) return;

  const groupCfg = dbHelper.getGroupConfig(groupJid);
  if (!groupCfg) return;

  for (const participant of participants) {
    const pJid = normalizeJid(participant);
    const num = extractNumber(pJid);
    if (!num || config.owners.includes(num)) continue;

    const hasLinkedBot = await checkIfLinkedBot(sock, pJid, participant);
    if (!hasLinkedBot) continue;

    logFn('DETECT', `كشاف رصد دخول عضو مرتبط ببوت: ${num} في القروب ${groupJid}`);

    if (groupCfg.detectorMode === 'kick') {
      const kickMsg = formatDecoratedMessage('إنذار وطرد — نظام الكشاف', [
        `🚨 *المخالف:* @${num}`,
        `🤖 *السبب:* الحساب مرتبط ببوت`,
        `🔨 *الإجراء:* تم الطرد فوراً لحماية القروب`
      ]);
      // الطرد أولاً ثم إرسال رسالة الإنذار بأقصى سرعة
      await sock.groupParticipantsUpdate(groupJid, [pJid], 'remove').catch(() => {});
      await sendBotMessage(sock, groupJid, { text: kickMsg, mentions: [pJid] }).catch(() => {});
    } else {
      const warnMsg = formatDecoratedMessage('تنبيه الكشاف (الطرد متوقف)', [
        `⚠️ *تنبيه:* دخل عضو جديد @${num} مرتبط ببوت`,
        `ℹ️ *ملاحظة:* وضع الطرد متوقف حالياً، تم التنبيه فقط`
      ]);
      await sendBotMessage(sock, groupJid, { text: warnMsg, mentions: [pJid] }).catch(() => {});
    }
  }
}

/**
 * تنفيذ وضع السفاح:
 * 1) طرد الشخص فوراً
 * 2) حذف كل جهات الاتصال
 * 3) قفل القروب
 * 4) رسالة تقرير واحدة فقط
 * 5) فتح القروب بعد دقيقة كاملة
 */
async function executeKillerFast(sock, groupJid, offenderJid, msg, logFn) {
  const offenderNum = extractNumber(offenderJid);
  const incidentKey = `${groupJid}:${offenderNum}`;
  let incident = killerIncidents.get(incidentKey);

  const isFirstInBatch = !incident;
  if (isFirstInBatch) {
    incident = {
      offenderJid,
      msgKeys: new Map(),
      reported: false,
      locked: false
    };
    killerIncidents.set(incidentKey, incident);

    // الخطوة 1: الطرد فوراً كأول خطوة قبل أي شيء آخر
    sock.groupParticipantsUpdate(groupJid, [offenderJid], 'remove').catch((err) => {
      logFn('WARN', `فشل الطرد الفوري للرقم ${offenderNum}: ${err.message}`);
    });

    // الخطوة 3: قفل القروب فوراً
    sock
      .groupSettingUpdate(groupJid, 'announcement')
      .then(() => {
        incident.locked = true;
      })
      .catch((err) => {
        logFn('WARN', `فشل قفل القروب ${groupJid}: ${err.message}`);
      });

    // جدولة فتح القروب بعد دقيقة كاملة
    if (unlockTimers.has(groupJid)) {
      clearTimeout(unlockTimers.get(groupJid));
    }
    const timer = setTimeout(() => {
      unlockTimers.delete(groupJid);
      sock
        .groupSettingUpdate(groupJid, 'not_announcement')
        .then(() => {
          const reopenText = formatDecoratedMessage('إعادة فتح القروب', [
            `🔓 *الحالة:* تم فتح الدردشة بعد انتهاء دقيقة التأمين`,
            `✨ *النتيجة:* القروب مفتوح الآن`
          ]);
          return sendBotMessage(sock, groupJid, { text: reopenText });
        })
        .catch(() => {});
    }, config.lockDurationMs);
    unlockTimers.set(groupJid, timer);

    // إرسال رسالة التقرير مرة واحدة فقط بعد ثانية واحدة من بدء الهجوم لضمان شمول عدد الجهات المحذوفة
    setTimeout(() => {
      const current = killerIncidents.get(incidentKey);
      killerIncidents.delete(incidentKey);
      if (!current || current.reported) return;
      current.reported = true;

      const reportText = formatDecoratedMessage('تمت مكافحة التبنيد بنجاح', [
        `🗡️ *النظام:* وضع السفاح السريع`,
        `👤 *المطرود:* @${offenderNum}`,
        `🗑️ *جهات الاتصال المحذوفة:* ${current.msgKeys.size}`,
        `🔒 *القروب:* مغلق لمدة دقيقة ثم يُفتح تلقائياً`
      ]);

      sendBotMessage(sock, groupJid, {
        text: reportText,
        mentions: [offenderJid]
      }).catch(() => {});
    }, 900);
  }

  // الخطوة 2: تسجيل وحذف جهة الاتصال فوراً
  if (msg?.key?.id && !incident.msgKeys.has(msg.key.id)) {
    incident.msgKeys.set(msg.key.id, msg.key);
    sock.sendMessage(groupJid, { delete: msg.key }).catch(() => {});
  }
}

async function handleIncomingMessage(sock, msg, logFn) {
  if (!msg?.message) return;
  if (msg.key?.id && botSentMessageIds.has(msg.key.id)) return;

  const remoteJid = msg.key.remoteJid;
  if (!remoteJid?.endsWith('@g.us')) return;

  const unwrapped =
    msg.message.ephemeralMessage?.message ||
    msg.message.viewOnceMessage?.message ||
    msg.message.viewOnceMessageV2?.message ||
    msg.message;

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

  logFn(
    'READ',
    `تم قراءة رسالة من ${senderNum || 'المالك'} في ${remoteJid}${trimmed ? ` | "${trimmed.slice(0, 35)}"` : ''}`
  );

  // فحص أي جهة اتصال يرسلها عضو غير مالك في قروب منصّب -> وضع السفاح الفوري
  const contacts = extractContactsFromMessage({ message: unwrapped });
  if (contacts.length > 0 && dbHelper.isGroupInstalled(remoteJid) && !ownerAuthorized) {
    logFn('KILLER', `سفاح: رصد جهة اتصال من ${senderNum} في ${remoteJid}`);
    await executeKillerFast(sock, remoteJid, normalizeJid(rawSender), msg, logFn);
    return;
  }

  if (!trimmed.startsWith(config.prefix)) return;
  if (!ownerAuthorized) {
    logFn('WARN', `محاولة أمر غير مصرح بها من ${senderNum}`);
    return;
  }

  const withoutPrefix = trimmed.slice(config.prefix.length).trim();
  const [rawCmd, ...args] = withoutPrefix.split(/\s+/);
  const cmd = (rawCmd || '').toLowerCase();

  // ¿اوامر
  if (cmd === 'اوامر' || cmd === 'أوامر' || cmd === 'commands' || cmd === 'menu') {
    const commandsList = formatDecoratedMessage('قائمة أوامر البوت الكاملة', [
      `📌 *${config.prefix}تنصيب* — ربط البوت بهذا القروب وتفعيل عمله فيه`,
      `🛑 *${config.prefix}الغاء_تنصيب* — فصل البوت وإيقاف عمله في هذا القروب`,
      `🔍 *${config.prefix}فحص* — فحص حالة الاتصال والقروبات المنصبة حالياً`,
      `🔭 *${config.prefix}كشاف* — فحص الريكويست والداخلين المرتبطين ببوت`,
      `   ↳ *${config.prefix}كشاف تشغيل* — رفض/طرد مع إنذار`,
      `   ↳ *${config.prefix}كشاف اطفاء* — تنبيه فقط بدون طرد`,
      `🗡️ *${config.prefix}سفاح* — درع الطرد الفوري وحذف جهات الاتصال`,
      `📜 *${config.prefix}اوامر* — عرض هذه القائمة`
    ]);

    await sendBotMessage(sock, remoteJid, { text: commandsList }, { quoted: msg });
    logFn('CMD', `عرض الأوامر في ${remoteJid}`);
    return;
  }

  // ¿تنصيب
  if (cmd === 'تنصيب') {
    const added = dbHelper.installGroup(remoteJid);
    const banner = getBannerBuffer();
    const replyText = formatDecoratedMessage(
      added ? 'تم تنصيب البوت بنجاح' : 'البوت منصوب مسبقاً هنا',
      [
        `📌 *القروب:* مفعّل ضمن قائمة الحماية`,
        `🛡️ *الوضع:* البوت يعمل حصراً في القروبات المنصبة`,
        `📜 *الأوامر:* اكتب ${config.prefix}اوامر`
      ]
    );

    if (banner) {
      await sendBotMessage(sock, remoteJid, { image: banner, caption: replyText }, { quoted: msg });
    } else {
      await sendBotMessage(sock, remoteJid, { text: replyText }, { quoted: msg });
    }
    logFn('CMD', `تنصيب في ${remoteJid}`);
    return;
  }

  if (!dbHelper.isGroupInstalled(remoteJid)) return;

  // ¿الغاء_تنصيب
  if (cmd === 'الغاء_تنصيب' || cmd === 'إلغاء_تنصيب' || cmd === 'الغاء-تنصيب') {
    dbHelper.uninstallGroup(remoteJid);
    const replyText = formatDecoratedMessage('تم إلغاء التنصيب', [
      `🛑 *الحالة:* تم فصل البوت عن هذا القروب`,
      `💤 *الوضع:* لن يستجيب لأي نشاط هنا حتى يتم تنصيبه مجدداً`
    ]);
    await sendBotMessage(sock, remoteJid, { text: replyText }, { quoted: msg });
    logFn('CMD', `إلغاء تنصيب في ${remoteJid}`);
    return;
  }

  // ¿فحص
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
      `🟢 *الاتصال:* متصل ويعمل بكفاءة (24/7)`,
      `📍 *هذا القروب:* منصوب ومفعّل`,
      `🔭 *الكشاف هنا:* ${currentCfg?.detectorMode === 'kick' ? 'طرد + إنذار' : 'تنبيه فقط (الطرد متوقف)'}`,
      `🗂️ *عدد القروبات المربوطة:* ${installedList.length}`,
      ...(groupNames.length ? ['📋 *القروبات المربوطة:*', ...groupNames] : [])
    ]);

    await sendBotMessage(sock, remoteJid, { text: replyText }, { quoted: msg });
    logFn('CMD', `فحص في ${remoteJid}`);
    return;
  }

  // ¿كشاف
  if (cmd === 'كشاف') {
    const sub = (args[0] || '').toLowerCase();
    if (['اطفاء', 'إطفاء', 'ايقاف', 'إيقاف', 'off'].includes(sub)) {
      dbHelper.setDetectorMode(remoteJid, 'warn');
      const replyText = formatDecoratedMessage('تحديث نظام الكشاف', [
        `🔭 *وضع الطرد:* متوقف (إطفاء)`,
        `🔔 *الآلية:* تنبيهك فقط عند رصد ريكويست أو دخول حساب مرتبط ببوت`
      ]);
      await sendBotMessage(sock, remoteJid, { text: replyText }, { quoted: msg });
      logFn('CMD', `إطفاء طرد الكشاف في ${remoteJid}`);
      return;
    }

    if (['تشغيل', 'on'].includes(sub)) {
      dbHelper.setDetectorMode(remoteJid, 'kick');
      const replyText = formatDecoratedMessage('تحديث نظام الكشاف', [
        `🔭 *وضع الطرد:* مُفعّل (تشغيل)`,
        `⚡ *الآلية:* رفض/طرد فوري مع إنذار لأي حساب مرتبط ببوت`
      ]);
      await sendBotMessage(sock, remoteJid, { text: replyText }, { quoted: msg });
      logFn('CMD', `تشغيل طرد الكشاف في ${remoteJid}`);
      return;
    }

    const currentMode =
      dbHelper.getGroupConfig(remoteJid)?.detectorMode === 'kick'
        ? 'مُفعّل (طرد + إنذار)'
        : 'متوقف (تنبيه فقط)';
    const helpText = formatDecoratedMessage('إعدادات أمر الكشاف', [
      `📌 *الحالة الحالية:* ${currentMode}`,
      `✅ *تشغيل الطرد:* ${config.prefix}كشاف تشغيل`,
      `🔕 *إطفاء الطرد (تنبيه فقط):* ${config.prefix}كشاف اطفاء`
    ]);
    await sendBotMessage(sock, remoteJid, { text: helpText }, { quoted: msg });
    return;
  }

  // ¿سفاح
  if (cmd === 'سفاح') {
    const replyText = formatDecoratedMessage('تفعيل وضع السفاح', [
      `🗡️ *الحالة:* جاهز ومفعّل بأقصى سرعة`,
      `⚡ *الترتيب:* طرد فوري أولاً > حذف كل جهات الاتصال > قفل القروب > تقرير واحد > فتح بعد دقيقة`
    ]);
    await sendBotMessage(sock, remoteJid, { text: replyText }, { quoted: msg });
    logFn('CMD', `تفعيل سفاح في ${remoteJid}`);
  }
}

module.exports = {
  handleIncomingMessage,
  handleGroupParticipantsUpdate,
  handleGroupJoinRequest
};
