const util = require('util');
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
  handleGroupParticipantsUpdate,
  handleGroupJoinRequest
} = require('./handlers/commands');

let isSocketOpen = false;
let isRestarting = false;
let activeSock = null;
let lastActivityAt = Date.now();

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

function isSignalSessionNoise(args) {
  const text = args
    .map((a) => {
      if (typeof a === 'string') return a;
      if (a && typeof a === 'object') {
        try {
          return util.inspect(a, { depth: 1, breakLength: Infinity });
        } catch (_) {
          return a.message || '';
        }
      }
      return '';
    })
    .join(' ');

  return /closing session|sessionentry|currentratchet|ephemeralkeypair|remoteidentitykey|bad mac|mac error|failed to decrypt|session error/i.test(
    text
  );
}

const origLog = console.log;
const origInfo = console.info;
const origWarn = console.warn;
const origError = console.error;

console.log = (...args) => {
  if (isSignalSessionNoise(args)) return;
  origLog.apply(console, args);
};
console.info = (...args) => {
  if (isSignalSessionNoise(args)) return;
  origInfo.apply(console, args);
};
console.warn = (...args) => {
  if (isSignalSessionNoise(args)) return;
  origWarn.apply(console, args);
};
console.error = (...args) => {
  if (isSignalSessionNoise(args)) return;
  origError.apply(console, args);
};

async function restartBot(reason = 'إعادة تشغيل تلقائية') {
  if (isRestarting) return;
  isRestarting = true;
  isSocketOpen = false;

  logEvent('RECONNECT', `${reason} — جاري إعادة تشغيل البوت...`);

  try {
    if (activeSock) {
      activeSock.ev.removeAllListeners();
      activeSock.end(new Error('Restarting socket'));
      activeSock = null;
    }
  } catch (_) {}

  setTimeout(() => {
    isRestarting = false;
    startBot().catch((err) => {
      logEvent('WARN', `فشل إعادة التشغيل: ${err.message}`);
      setTimeout(() => restartBot('محاولة ثانية'), 5000);
    });
  }, 2500);
}

async function startBot() {
  if (isRestarting) return;
  logEvent('BOOT', `جاري تشغيل ${config.botName}...`);

  const { state, saveCreds } = await useMultiFileAuthState('./session_auth');
  const { version } = await fetchLatestBaileysVersion().catch(() => ({ version: [2, 3000, 1015901307] }));

  const sock = makeWASocket({
    version,
    logger: pino({ level: 'silent' }),
    printQRInTerminal: false,
    auth: state,
    browser: ['Ubuntu', 'Chrome', '124.0.0.0'],
    markOnlineOnConnect: true,
    syncFullHistory: false,
    keepAliveIntervalMs: 25000,
    connectTimeoutMs: 60000
  });

  activeSock = sock;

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
    lastActivityAt = Date.now();

    if (connection === 'open') {
      isSocketOpen = true;
      logEvent('ONLINE', `تم الاتصال بواتساب بنجاح والعمل مستمر 24/7.`);
    } else if (connection === 'close') {
      isSocketOpen = false;
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      const shouldReconnect = statusCode !== DisconnectReason.loggedOut;

      if (shouldReconnect) {
        logEvent('WARN', `انقطع الاتصال (رمز: ${statusCode || 'غير معروف'})، جاري إعادة الربط...`);
        restartBot('انقطاع الاتصال');
      } else {
        logEvent('WARN', `تم تسجيل الخروج من الجلسة (loggedOut). احذف مجلد session_auth وأعد الربط.`);
      }
    }
  });

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (!['notify', 'append'].includes(type) || !Array.isArray(messages)) return;
    lastActivityAt = Date.now();

    for (const msg of messages) {
      handleIncomingMessage(sock, msg, (t, m) => {
        lastActivityAt = Date.now();
        logEvent(t, m);
      }).catch((err) => {
        if (!/bad mac|decrypt/i.test(err?.message || '')) {
          logEvent('WARN', `خطأ أثناء معالجة رسالة: ${err.message}`);
        }
      });
    }
  });

  sock.ev.on('group-participants.update', async (update) => {
    lastActivityAt = Date.now();
    handleGroupParticipantsUpdate(sock, update, logEvent).catch((err) => {
      logEvent('WARN', `خطأ في مراقبة الأعضاء: ${err.message}`);
    });
  });

  sock.ev.on('group.join-request', async (requestEvent) => {
    lastActivityAt = Date.now();
    handleGroupJoinRequest(sock, requestEvent, logEvent).catch((err) => {
      logEvent('WARN', `خطأ في مراقبة طلبات الانضمام: ${err.message}`);
    });
  });
}

// مراقب صحة الاتصال كل 45 ثانية
setInterval(() => {
  if (isRestarting) return;
  if (!isSocketOpen) {
    restartBot('الاتصال غير مفتوح أثناء الفحص الدوري');
  }
}, 45000);

process.on('uncaughtException', (err) => {
  if (isSignalSessionNoise([err?.message || ''])) return;
  logEvent('WARN', `خطأ غير متوقع: ${err.message}`);
  restartBot('تعافي من خطأ غير متوقع');
});

process.on('unhandledRejection', (reason) => {
  const msg = reason?.message || String(reason || '');
  if (isSignalSessionNoise([msg])) return;
  logEvent('WARN', `وعد مرفوض غير معالج: ${msg}`);
});

startBot().catch((err) => {
  logEvent('WARN', `خطأ فادح أثناء التشغيل: ${err.message}`);
});
