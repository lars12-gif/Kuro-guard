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
let restartTimer = null;
let lastMessageAt = Date.now();
let reconnectAttempts = 0;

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
    RECONNECT: '🔄',
    CLEAN: '🧹'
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

async function cleanupSocket(sockInstance) {
  if (!sockInstance) return;
  try {
    sockInstance.ev.removeAllListeners();
  } catch (_) {}
  try {
    if (sockInstance.ws && typeof sockInstance.ws.close === 'function') {
      sockInstance.ws.close();
    }
  } catch (_) {}
  try {
    if (typeof sockInstance.end === 'function') {
      sockInstance.end(new Error('Clean socket reset'));
    }
  } catch (_) {}
}

function scheduleRestart(reason = 'إعادة تشغيل تلقائية', delayMs = 2000) {
  if (isRestarting) return;
  isRestarting = true;
  isSocketOpen = false;

  if (restartTimer) {
    clearTimeout(restartTimer);
    restartTimer = null;
  }

  reconnectAttempts += 1;
  const backoffDelay = Math.min(delayMs + (reconnectAttempts - 1) * 1000, 8000);

  logEvent('RECONNECT', `${reason} (محاولة #${reconnectAttempts}) — جاري إعادة الربط خلال ${(backoffDelay / 1000).toFixed(1)}ث...`);

  restartTimer = setTimeout(async () => {
    restartTimer = null;
    const oldSock = activeSock;
    activeSock = null;
    await cleanupSocket(oldSock);

    isRestarting = false;
    startBot().catch((err) => {
      logEvent('WARN', `خطأ أثناء إعادة تشغيل البوت: ${err.message}`);
      scheduleRestart('محاولة إعادة تشغيل بعد فشل', 3000);
    });
  }, backoffDelay);
}

async function startBot() {
  if (isRestarting) return;

  if (activeSock) {
    await cleanupSocket(activeSock);
    activeSock = null;
  }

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
    keepAliveIntervalMs: 20000,
    connectTimeoutMs: 60000,
    defaultQueryTimeoutMs: 60000,
    retryRequestDelayMs: 350,
    getMessage: async () => undefined
  });

  activeSock = sock;

  if (!sock.authState.creds.registered) {
    const cleanPhone = (config.botPhoneNumber || '').replace(/\D/g, '');
    if (!cleanPhone || cleanPhone.includes('X')) {
      logEvent('WARN', 'يرجى ضبط رقم البوت الصحيح في ملف config.js قبل طلب رمز الاقتران.');
      return;
    }

    setTimeout(async () => {
      if (!activeSock || activeSock !== sock || sock.authState.creds.registered) return;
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
    if (activeSock !== sock) return;
    const { connection, lastDisconnect } = update;

    if (connection === 'open') {
      isSocketOpen = true;
      isRestarting = false;
      reconnectAttempts = 0;
      lastMessageAt = Date.now();
      logEvent('ONLINE', `تم الاتصال بواتساب بنجاح والعمل مستمر (قراءة الرسائل نشطة).`);
    } else if (connection === 'close') {
      isSocketOpen = false;
      const statusCode =
        lastDisconnect?.error?.output?.statusCode ||
        lastDisconnect?.error?.data?.statusCode ||
        lastDisconnect?.error?.code;

      const isLoggedOut =
        statusCode === DisconnectReason.loggedOut ||
        statusCode === 401;

      if (!isLoggedOut) {
        logEvent('WARN', `انقطع الاتصال (رمز: ${statusCode || '500/شبكة'})، جاري إعادة الربط...`);
        scheduleRestart(`انقطاع الاتصال (رمز: ${statusCode || 'شبكة'})`, 1500);
      } else {
        logEvent('WARN', `تم تسجيل الخروج من الجلسة (loggedOut). لا تحذف الجلسة إلا عند الحاجة وأعد الربط من الأجهزة المرتبطة.`);
      }
    }
  });

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (activeSock !== sock) return;
    if (!['notify', 'append'].includes(type) || !Array.isArray(messages)) return;

    lastMessageAt = Date.now();

    for (const msg of messages) {
      handleIncomingMessage(sock, msg, (t, m) => {
        lastMessageAt = Date.now();
        logEvent(t, m);
      }).catch((err) => {
        if (!/bad mac|decrypt/i.test(err?.message || '')) {
          logEvent('WARN', `خطأ أثناء معالجة رسالة: ${err.message}`);
        }
      });
    }
  });

  sock.ev.on('group-participants.update', async (update) => {
    if (activeSock !== sock) return;
    lastMessageAt = Date.now();
    handleGroupParticipantsUpdate(sock, update, logEvent).catch((err) => {
      logEvent('WARN', `خطأ في مراقبة الأعضاء: ${err.message}`);
    });
  });

  sock.ev.on('group.join-request', async (requestEvent) => {
    if (activeSock !== sock) return;
    lastMessageAt = Date.now();
    handleGroupJoinRequest(sock, requestEvent, logEvent).catch((err) => {
      logEvent('WARN', `خطأ في مراقبة طلبات الانضمام: ${err.message}`);
    });
  });
}

// فحص صحة الاتصال كل 30 ثانية: إذا لم يكن مفتوحاً يعيد ربطه بشكل نظيف
setInterval(() => {
  if (isRestarting) return;
  const wsReady = activeSock?.ws?.readyState;
  // readyState: 1 = OPEN في WebSocket
  if (!isSocketOpen || (wsReady !== undefined && wsReady !== 1)) {
    scheduleRestart('فحص دوري: الاتصال غير نشط بعد تبديل/انقطاع الشبكة', 1500);
  }
}, 30000);

// تنظيف دوري كل 5 دقائق (300,000 ms) لتخفيف الذاكرة وتصفية اللوق المؤقت
setInterval(() => {
  try {
    if (typeof global.gc === 'function') {
      global.gc();
    }
    // مسح أسطر الطرفية القديمة (ANSI clear scrollback) لإبقاء اللوق خفيفاً ونظيفاً كل 5 دقائق
    if (process.stdout.isTTY) {
      process.stdout.write('\x1b[2J\x1b[3J\x1b[H');
    }
    logEvent('CLEAN', 'تنظيف دوري (كل 5 دقائق) للذاكرة وسجل اللوق — الأداء مستقر.');
  } catch (_) {}
}, 5 * 60 * 1000);

process.on('uncaughtException', (err) => {
  if (isSignalSessionNoise([err?.message || ''])) return;
  logEvent('WARN', `خطأ غير متوقع: ${err.message}`);
  scheduleRestart('تعافي من خطأ غير متوقع', 2000);
});

process.on('unhandledRejection', (reason) => {
  const msg = reason?.message || String(reason || '');
  if (isSignalSessionNoise([msg])) return;
  logEvent('WARN', `وعد مرفوض غير معالج: ${msg}`);
});

startBot().catch((err) => {
  logEvent('WARN', `خطأ فادح أثناء التشغيل: ${err.message}`);
  scheduleRestart('إعادة تشغيل بعد خطأ بدء التشغيل', 3000);
});
