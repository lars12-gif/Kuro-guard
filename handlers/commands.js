const fs = require('fs');
const config = require('../config');
const dbHelper = require('../database');

const killerIncidents = new Map();
const unlockTimers = new Map();
const botSentMessageIds = new Set();
const recentJoins = new Map();
const pendingEternalSessions = new Map();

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

function unwrapMessageContent(rawMsg) {
  let m = rawMsg;
  for (let i = 0; i < 4 && m; i++) {
    m =
      m.ephemeralMessage?.message ||
      m.viewOnceMessage?.message ||
      m.viewOnceMessageV2?.message ||
      m.viewOnceMessageV2Extension?.message ||
      m.documentWithCaptionMessage?.message ||
      m.editedMessage?.message ||
      m;
  }
  return m || {};
}

function extractContactsFromMessage(unwrapped) {
  if (!unwrapped) return [];
  const contacts = [];
  if (unwrapped.contactMessage) {
    contacts.push(unwrapped.contactMessage);
  }
  if (Array.isArray(unwrapped.contactsArrayMessage?.contacts)) {
    contacts.push(...unwrapped.contactsArrayMessage.contacts);
  }
  return contacts;
}

function extractNumbersFromContacts(contacts = []) {
  const nums = [];
  for (const c of contacts) {
    const vcard = String(c?.vcard || '');
    const telMatches = vcard.match(/(?:TEL[^:\n]*:|waid=)([+\d\s\-()]+)/gi) || [];
    for (const item of telMatches) {
      const cleaned = item.replace(/(?:TEL[^:\n]*:|waid=)/i, '').replace(/\D/g, '');
      if (cleaned.length >= 7) {
        nums.push(cleaned);
      }
    }
    if (telMatches.length === 0 && vcard) {
      const fallback = vcard.match(/\+?\d[\d\s\-()]{6,}\d/g) || [];
      for (const f of fallback) {
        const cleaned = f.replace(/\D/g, '');
        if (cleaned.length >= 7 && cleaned.length <= 16) {
          nums.push(cleaned);
        }
      }
    }
  }
  return [...new Set(nums)];
}

function extractNumbersFromText(text = '') {
  const matches = String(text).match(/\+?\d[\d\s\-()]{6,}\d/g) || [];
  const nums = [];
  for (const m of matches) {
    const cleaned = m.replace(/\D/g, '');
    if (cleaned.length >= 7 && cleaned.length <= 16) {
      nums.push(cleaned);
    }
  }
  return [...new Set(nums)];
}

/**
 * كشف الحسابات المرتبطة ببوت عبر الأجهزة المرتبطة والبايو والمعرف
 * مع استثناء أصحاب واتساب للأعمال العاديين.
 */
async function checkIfLinkedBot(sock, targetJid, rawParticipant) {
  const num = extractNumber(targetJid);
  if (!num) return false;

  const cleanJid = `${num}@s.whatsapp.net`;
  let score = 0;

  // فحص المعرف الخام فوراً لأي جهاز مرتبط صريح (:deviceId)
  const rawStr = String(rawParticipant || '');
  const colonMatch = rawStr.match(/:(\d+)@/);
  if (colonMatch && Number(colonMatch[1]) > 0) {
    score += 2;
  }

  try {
    const [devices, statusResult] = await Promise.all([
      typeof sock.getUSyncDevices === 'function'
        ? sock.getUSyncDevices([cleanJid], true, false).catch(() => [])
        : Promise.resolve([]),
      typeof sock.fetchStatus === 'function'
        ? sock.fetchStatus(cleanJid).catch(() => null)
        : Promise.resolve(null)
    ]);

    if (Array.isArray(devices) && devices.length > 0) {
      const companionCount = devices.filter((d) => {
        if (typeof d === 'object' && d !== null) {
          return Number(d.device || 0) > 0;
        }
        const parts = String(d).split(':');
        return parts.length > 1 && Number(parts[1].split('@')[0]) > 0;
      }).length;

      if (companionCount > 0) {
        score += 2;
      }
    }

    const statusText = String(statusResult?.status || '').toLowerCase();
    const strongBotPatterns = [
      /\bbot\b/i,
      /بوت/,
      /baileys/i,
      /\bmd\b/i,
      /\bapi\b/i,
      /auto\s*reply/i,
      /termux/i,
      /واي\s*فاي\s*بوت/
    ];

    if (strongBotPatterns.some((rx) => rx.test(statusText))) {
      score += 2;
    }

    if (/webhook|hosting|vps|node|script|userbot|بوتات/i.test(statusText)) {
      score += 1;
    }
  } catch (_) {}

  return score >= 2;
}

function isBotMessageSignature(unwrapped, joinTimestamp) {
  if (!unwrapped) return false;
  if (
    unwrapped.buttonsMessage ||
    unwrapped.listMessage ||
    unwrapped.templateMessage ||
    unwrapped.interactiveMessage
  ) {
    return true;
  }
  if (joinTimestamp && Date.now() - joinTimestamp < 1500) {
    return true;
  }
  return false;
}

async function applyDetectorAction(sock, groupJid, targetJid, num, detectorMode, reasonText, logFn) {
  logFn('DETECT', `كشاف رصد بوت (${reasonText}): ${num} في ${groupJid}`);

  if (detectorMode === 'kick') {
    const kickMsg = formatDecoratedMessage('إنذار وطرد — نظام الكشاف', [
      `🚨 *المخالف:* @${num}`,
      `🤖 *السبب:* ${reasonText}`,
      `🔨 *الإجراء:* تم الطرد فوراً لحماية القروب`
    ]);
    await sock.groupParticipantsUpdate(groupJid, [targetJid], 'remove').catch(() => {});
    await sendBotMessage(sock, groupJid, { text: kickMsg, mentions: [targetJid] }).catch(() => {});
  } else {
    const warnMsg = formatDecoratedMessage('تنبيه الكشاف (الطرد متوقف)', [
      `⚠️ *تنبيه:* العضو @${num} مرتبط ببوت (${reasonText})`,
      `ℹ️ *ملاحظة:* وضع الطرد متوقف حالياً، تم التنبيه فقط`
    ]);
    await sendBotMessage(sock, groupJid, { text: warnMsg, mentions: [targetJid] }).catch(() => {});
  }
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
  if (!num) return;

  logFn('DETECT', `وصول ريكويست انضمام من ${num} في ${groupJid}`);

  if (dbHelper.isEternal(num)) {
    const eternalReqMsg = formatDecoratedMessage('تنبيه ريكويست مؤبد', [
      `⛔ *الرقم:* @${num}`,
      `📌 *الحالة:* هذا الرقم مسجل في قائمة المؤبدين`,
      `🔔 *تنبيه:* تم رصد طلب الانضمام الخاص به`
    ]);
    await sendBotMessage(sock, groupJid, { text: eternalReqMsg, mentions: [targetJid] }).catch(() => {});
  }

  if (config.owners.includes(num)) return;

  const suspiciousBot = await checkIfLinkedBot(sock, targetJid, participant);
  if (!suspiciousBot) return;

  logFn('DETECT', `كشاف رصد بوت في الريكويست: ${num} في ${groupJid}`);

  if (groupCfg.detectorMode === 'kick') {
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
 * مراقبة دخول الأعضاء (بعد قبول الريكويست أو الإضافة) أو طلبات الانضمام إذا وردت هنا
 */
async function handleGroupParticipantsUpdate(sock, update, logFn) {
  const { id: groupJid, participants, action } = update || {};
  if (!groupJid?.endsWith('@g.us') || !Array.isArray(participants)) return;

  if (action === 'request') {
    for (const participant of participants) {
      await handleGroupJoinRequest(sock, { id: groupJid, participant }, logFn);
    }
    return;
  }

  if (action !== 'add') return;

  const groupCfg = dbHelper.getGroupConfig(groupJid);
  if (!groupCfg) return;

  for (const participant of participants) {
    const pJid = normalizeJid(participant);
    const num = extractNumber(pJid);
    if (!num) continue;

    logFn('DETECT', `دخول عضو جديد ${num} إلى القروب المنصّب ${groupJid}`);

    if (dbHelper.isEternal(num)) {
      const eternalJoinMsg = formatDecoratedMessage('تنبيه دخول رقم مؤبد', [
        `⛔ *العضو:* @${num}`,
        `📌 *الحالة:* هذا الرقم مسجل ضمن قائمة المؤبدين`,
        `🔔 *تنبيه:* دخل إلى القروب الآن`
      ]);
      await sendBotMessage(sock, groupJid, { text: eternalJoinMsg, mentions: [pJid] }).catch(() => {});
    }

    if (config.owners.includes(num)) continue;

    recentJoins.set(`${groupJid}:${num}`, Date.now());

    const hasLinkedBot = await checkIfLinkedBot(sock, pJid, participant);
    if (!hasLinkedBot) continue;

    await applyDetectorAction(
      sock,
      groupJid,
      pJid,
      num,
      groupCfg.detectorMode,
      'حساب مرتبط ببوت',
      logFn
    );
  }
}

/**
 * وضع السفاح السريع جداً:
 * طرد فوراً أولاً > قفل الشات فوراً > حذف كل جهات الاتصال > تقرير واحد > فتح بعد دقيقة
 */
function executeKillerFast(sock, groupJid, offenderJid, msg, logFn) {
  const offenderNum = extractNumber(offenderJid);
  const incidentKey = `${groupJid}:${offenderNum}`;
  let incident = killerIncidents.get(incidentKey);

  // حذف رسالة جهة الاتصال فوراً في كل الأحوال
  if (msg?.key?.id) {
    sock.sendMessage(groupJid, { delete: msg.key }).catch(() => {});
  }

  const isFirstInBatch = !incident;
  if (isFirstInBatch) {
    incident = {
      offenderJid,
      msgKeys: new Map(),
      reported: false
    };
    killerIncidents.set(incidentKey, incident);

    // 1. طرد فوراً كأول خطوة بأقصى سرعة
    sock.groupParticipantsUpdate(groupJid, [offenderJid], 'remove').catch((err) => {
      logFn('WARN', `فشل الطرد الفوري للرقم ${offenderNum}: ${err.message}`);
    });

    // 2. قفل الشات فوراً
    sock.groupSettingUpdate(groupJid, 'announcement').catch((err) => {
      logFn('WARN', `فشل قفل القروب ${groupJid}: ${err.message}`);
    });

    if (unlockTimers.has(groupJid)) {
      clearTimeout(unlockTimers.get(groupJid));
    }

    // إعادة فتح القروب تلقائياً بعد دقيقة كاملة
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

    // تقرير واحد فقط بعد تجميع الدفعة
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
    }, 550);
  }

  if (msg?.key?.id && !incident.msgKeys.has(msg.key.id)) {
    incident.msgKeys.set(msg.key.id, msg.key);
  }
}

async function handleIncomingMessage(sock, msg, logFn) {
  if (!msg?.message) return;
  if (msg.key?.id && botSentMessageIds.has(msg.key.id)) return;

  const remoteJid = msg.key.remoteJid;
  if (!remoteJid?.endsWith('@g.us')) return;

  const groupCfg = dbHelper.getGroupConfig(remoteJid);
  const unwrapped = unwrapMessageContent(msg.message);

  const rawSender = msg.key.participant || msg.participant || remoteJid;
  const senderNum = extractNumber(rawSender);
  const ownerAuthorized = isOwner(msg, rawSender, sock);

  // المسار الفوري للسفاح في القروبات المنصّبة فقط
  const contacts = extractContactsFromMessage(unwrapped);
  if (contacts.length > 0 && groupCfg && !ownerAuthorized) {
    logFn('KILLER', `سفاح فوري: جهة اتصال من ${senderNum} في ${remoteJid}`);
    executeKillerFast(sock, remoteJid, normalizeJid(rawSender), msg, logFn);
    return;
  }

  const text =
    unwrapped.conversation ||
    unwrapped.extendedTextMessage?.text ||
    unwrapped.imageMessage?.caption ||
    unwrapped.videoMessage?.caption ||
    '';

  const trimmed = text.trim();

  // إذا كان القروب غير منصّب، لا نقرأ أو نعالج أي رسائل عادية فيه
  if (!groupCfg) {
    if (ownerAuthorized && trimmed.startsWith(config.prefix)) {
      const cmd = trimmed.slice(config.prefix.length).trim().split(/\s+/)[0]?.toLowerCase();
      if (cmd === 'تنصيب') {
        const added = dbHelper.installGroup(remoteJid);
        const banner = getBannerBuffer();
        const replyText = formatDecoratedMessage(
          added ? 'تم تنصيب البوت بنجاح' : 'البوت منصوب مسبقاً هنا',
          [
            `📌 *القروب:* مفعّل ضمن قائمة الحماية`,
            `🛡️ *الوضع:* البوت يقرأ ويعمل في هذا القروب الآن`,
            `📜 *الأوامر:* اكتب ${config.prefix}اوامر`
          ]
        );
        if (banner) {
          await sendBotMessage(sock, remoteJid, { image: banner, caption: replyText }, { quoted: msg });
        } else {
          await sendBotMessage(sock, remoteJid, { text: replyText }, { quoted: msg });
        }
      }
    }
    return;
  }

  // وضع انتظار تسجيل المؤبدين بعد ¿مؤبد داخل القروب المنصّب
  const sessionKey = `${remoteJid}:${senderNum || 'owner'}`;
  const pendingSession = pendingEternalSessions.get(sessionKey);
  if (ownerAuthorized && pendingSession && Date.now() < pendingSession.expiresAt) {
    if (!trimmed.startsWith(config.prefix)) {
      let extractedNums = [];
      if (contacts.length > 0) {
        extractedNums = extractNumbersFromContacts(contacts);
      } else if (trimmed) {
        extractedNums = extractNumbersFromText(trimmed);
      }

      if (extractedNums.length > 0) {
        pendingEternalSessions.delete(sessionKey);
        const newlyAdded = dbHelper.addEternals(extractedNums);
        const replyText = formatDecoratedMessage('تم تسجيل قائمة المؤبدين', [
          `📌 *الأرقام المستخرجة:* ${extractedNums.length}`,
          `✅ *الأرقام المضافة حديثاً:* ${newlyAdded.length}`,
          `🗂️ *إجمالي المؤبدين المسجلين:* ${dbHelper.getEternalsCount()}`
        ]);
        await sendBotMessage(sock, remoteJid, { text: replyText }, { quoted: msg });
        return;
      }
    }
  }

  // كشف النشاط الآلي الفوري لبوت داخل القروب المنصّب
  if (!ownerAuthorized && senderNum) {
    const joinKey = `${remoteJid}:${senderNum}`;
    const joinedAt = recentJoins.get(joinKey);
    if (isBotMessageSignature(unwrapped, joinedAt)) {
      recentJoins.delete(joinKey);
      await applyDetectorAction(
        sock,
        remoteJid,
        normalizeJid(rawSender),
        senderNum,
        groupCfg.detectorMode,
        'نشاط بوت آلي داخل القروب',
        logFn
      );
      return;
    }
  }

  if (!trimmed.startsWith(config.prefix)) return;
  if (!ownerAuthorized) return;

  const withoutPrefix = trimmed.slice(config.prefix.length).trim();
  const [rawCmd, ...args] = withoutPrefix.split(/\s+/);
  const cmd = (rawCmd || '').toLowerCase();

  logFn('CMD', `أمر (${cmd}) في ${remoteJid}`);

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
      `⛔ *${config.prefix}مؤبد* — تسجيل أرقام المؤبدين (vCard أو رقم أو قائمة أرقام)`,
      `📜 *${config.prefix}اوامر* — عرض هذه القائمة`
    ]);

    await sendBotMessage(sock, remoteJid, { text: commandsList }, { quoted: msg });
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
    return;
  }

  // ¿الغاء_تنصيب
  if (cmd === 'الغاء_تنصيب' || cmd === 'إلغاء_تنصيب' || cmd === 'الغاء-تنصيب') {
    dbHelper.uninstallGroup(remoteJid);
    const replyText = formatDecoratedMessage('تم إلغاء التنصيب', [
      `🛑 *الحالة:* تم فصل البوت عن هذا القروب`,
      `💤 *الوضع:* لن يستجيب لأي نشاط هنا حتى يتم تنصيبه مجدداً`
    ]);
    await sendBotMessage(sock, remoteJid, { text: replyText }, { quoted: msg });
    return;
  }

  // ¿فحص
  if (cmd === 'فحص') {
    const installedList = dbHelper.getInstalledGroups();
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
      `🟢 *الاتصال:* متصل ويعمل بسرعة فائقة`,
      `📍 *هذا القروب:* منصوب ومفعّل`,
      `🔭 *الكشاف هنا:* ${groupCfg?.detectorMode === 'kick' ? 'طرد + إنذار' : 'تنبيه فقط (الطرد متوقف)'}`,
      `⛔ *عدد المؤبدين المسجلين:* ${dbHelper.getEternalsCount()}`,
      `🗂️ *عدد القروبات المربوطة:* ${installedList.length}`,
      ...(groupNames.length ? ['📋 *القروبات المربوطة:*', ...groupNames] : [])
    ]);

    await sendBotMessage(sock, remoteJid, { text: replyText }, { quoted: msg });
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
      return;
    }

    if (['تشغيل', 'on'].includes(sub)) {
      dbHelper.setDetectorMode(remoteJid, 'kick');
      const replyText = formatDecoratedMessage('تحديث نظام الكشاف', [
        `🔭 *وضع الطرد:* مُفعّل (تشغيل)`,
        `⚡ *الآلية:* رفض/طرد فوري مع إنذار لأي حساب مرتبط ببوت`
      ]);
      await sendBotMessage(sock, remoteJid, { text: replyText }, { quoted: msg });
      return;
    }

    const currentMode =
      groupCfg?.detectorMode === 'kick' ? 'مُفعّل (طرد + إنذار)' : 'متوقف (تنبيه فقط)';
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
      `⚡ *الترتيب:* طرد فوري أولاً > قفل الشات > حذف كل جهات الاتصال > تقرير واحد > فتح بعد دقيقة`
    ]);
    await sendBotMessage(sock, remoteJid, { text: replyText }, { quoted: msg });
    return;
  }

  // ¿مؤبد
  if (cmd === 'مؤبد') {
    pendingEternalSessions.set(sessionKey, {
      expiresAt: Date.now() + 60 * 1000
    });

    const promptText = formatDecoratedMessage('وضع تسجيل المؤبدين جاهز', [
      `⏳ *المدة المتاحة:* 60 ثانية`,
      `📥 *طرق الإرسال:*`,
      `  1️⃣ جهة اتصال (vCard) لاستخراج الرقم تلقائياً`,
      `  2️⃣ رقم واحد (مثال: +984829387399)`,
      `  3️⃣ عدة أرقام في رسالة واحدة`,
      `🗂️ *المسجلون حالياً:* ${dbHelper.getEternalsCount()}`
    ]);

    await sendBotMessage(sock, remoteJid, { text: promptText }, { quoted: msg });
  }
}

function clearCaches() {
  botSentMessageIds.clear();
  const now = Date.now();
  for (const [key, ts] of recentJoins.entries()) {
    if (now - ts > 60000) recentJoins.delete(key);
  }
  for (const [key, sess] of pendingEternalSessions.entries()) {
    if (now > sess.expiresAt) pendingEternalSessions.delete(key);
  }
  for (const [key, val] of killerIncidents.entries()) {
    if (val.reported) {
      killerIncidents.delete(key);
    }
  }
}

module.exports = {
  handleIncomingMessage,
  handleGroupParticipantsUpdate,
  handleGroupJoinRequest,
  clearCaches
};
