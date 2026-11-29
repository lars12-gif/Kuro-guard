const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion
} = require('@whiskeysockets/baileys');
const pino = require('pino');
const config = require('./config');
const {
  handleIncomingMessage,
  handleGroupParticipantsUpdate
} = require('./handlers/commands');

// سجل منظم خالٍ من رسائل Bad MAC المزعجة
function logEvent(type, message) {
  const time = new Date().toLocaleTimeString('ar-IQ', { hour12: false });
  const icons = {
    BOOT: '🚀',
    PAIR: '🔑',
    ONLINE: '🟢',
    READ: '📖',
    CMD: '⚡',
    DETECT: '🔭',
    KILLER: '🗡️',
    WARN: '⚠️',
    RECONNECT: '🔄'
  };
  const icon = icons[type] || '📌';
  console.log(`[${time}] ${icon} [${type}] ${message}`);
}

// فلترة أخطاء فك التشفير والـ Bad MAC في المخرجات القياسية
const originalConsoleError = console.error;
console.error = (...args) => {
  const text = args.map((a) => (typeof a === 'string' ? a : a?.message || '')).join(' ');
  if (/bad mac|mac error|failed to decrypt|session error/i.test(text)) {
    return; // تجاهل رسائل Bad MAC المزعجة
  }
  originalConsoleError.apply(console, args);
};

async function startBot() {
  logEvent('BOOT', `جاري تشغيل ${config.botName}...`);

  const { state, saveCreds } = await useMultiFileAuthState('./session_auth');
  const { version } = await fetchLatestBaileysVersion().catch(() => ({ version: [2, 3000, 1015901307] }));

  // مستوى اللوق silent يمنع طباعة أخطاء Bad MAC الداخلية من مكتبة libsignal
  const logger = pino({ level: 'silent' });

  const sock = makeWASocket({
    version,
    logger,
    printQRInTerminal: false,
    auth: state,
    browser: ['Ubuntu', 'Chrome', '124.0.0.0'],
    markOnlineOnConnect: true,
    syncFullHistory: false
  });

  // طلب رمز الاقتران إذا لم يكن الحساب مسجلاً مسبقاً
  if (!sock.authState.creds.registered) {
    const cleanPhone = (config.botPhoneNumber || '').replace(/\D/g, '');
    if (!cleanPhone || cleanPhone.includes('X')) {
      logEvent('WARN', 'يرجى ضبط رقم البوت الصحيح في ملف config.js قبل طلب رمز الاقتران.');
      return;
    }

    setTimeout(async () => {
      try {
        const code = await sock.requestPairingCode(cleanPhone);
        const formattedCode = code?.match(/.{1,4}/g)?.join('-') || code;
        logEvent('PAIR', `رمز الاقتران للرقم (${cleanPhone}): [ ${formattedCode} ]`);
        console.log(`\n========================================`);
        console.log(`   رمز الاقتران (Pairing Code): ${formattedCode}`);
        console.log(`   أدخله في واتساب: الأجهزة المرتبطة > ربط جهاز > الربط برقم الهاتف`);
        console.log(`========================================\n`);
      } catch (err) {
        logEvent('WARN', `فشل طلب رمز الاقتران: ${err.message}`);
      }
    }, 2500);
  }

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', (update) => {
    const { connection, lastDisconnect } = update;

    if (connection === 'open') {
      logEvent('ONLINE', `تم الاتصال بواتساب بنجاح والعمل مستمر 24/7.`);
    } else if (connection === 'close') {
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      const shouldReconnect = statusCode !== DisconnectReason.loggedOut;

      if (shouldReconnect) {
        logEvent('RECONNECT', `انقطع الاتصال مؤقتاً (رمز: ${statusCode || 'غير معروف'})، جاري إعادة الاتصال...`);
        setTimeout(() => startBot(), 3000);
      } else {
        logEvent('WARN', `تم تسجيل الخروج من الجلسة. احذف مجلد session_auth وأعد الربط.`);
      }
    }
  });

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify' || !Array.isArray(messages)) return;

    for (const msg of messages) {
      try {
        await handleIncomingMessage(sock, msg, logEvent);
      } catch (err) {
        if (!/bad mac|decrypt/i.test(err?.message || '')) {
          logEvent('WARN', `خطأ أثناء معالجة رسالة: ${err.message}`);
        }
      }
    }
  });

  sock.ev.on('group-participants.update', async (update) => {
    try {
      await handleGroupParticipantsUpdate(sock, update, logEvent);
    } catch (err) {
      logEvent('WARN', `خطأ في مراقبة الأعضاء: ${err.message}`);
    }
  });
}

startBot().catch((err) => {
  logEvent('WARN', `خطأ فادح أثناء التشغيل: ${err.message}`);
});
