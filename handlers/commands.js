const util = require('util');
const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  Browsers
} = require('@whiskeysockets/baileys');
const pino = require('pino');
const config = require('./config');
const {
  handleIncomingMessage,
  handleGroupParticipantsUpdate,
  handleGroupJoinRequest,
  clearCaches
} = require('./handlers/commands');

let isSocketOpen = false;
let isRestarting = false;
let activeSock = null;
let restartTimer = null;
let reconnectAttempts = 0;

function logEvent(type, message) {
  const time = new Date().toLocaleTimeString('ar-IQ', { hour12: false });
  const icons = {
    BOOT: '🚀',
    PAIR: '🔑',
    ONLINE: '🔴',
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

  return /closing session|closing open session|incoming prekey bundle|sessionentry|currentratchet|ephemeralkeypair|remoteidentitykey|bad mac|mac error|failed to decrypt|session error/i.test(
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

function scheduleRestart(reason = 'إعادة تشغيل تلقائية', delayMs = 5000) {
  if (isRestarting) return;

  if (reconnectAttempts >= 8) {
    logEvent('WARN', 'تم بلوغ الحد الأقصى لمحاولات إعادة الربط المتتالية لتجنب استهلاك المعالج.');
    return;
  }

  isRestarting = true;
  isSocketOpen = false;

  if (restartTimer) {
    clearTimeout(restartTimer);
    restartTimer = null;
  }

  reconnectAttempts += 1;
  const backoffDelay = Math.min(delayMs * reconnectAttempts, 30000);

  logEvent('RECONNECT', `${reason} (محاولة #${reconnectAttempts}) — خلال ${(backoffDelay / 1000).toFixed(0)}ث...`);

  restartTimer = setTimeout(async () => {
    restartTimer = null;
    const oldSock = activeSock;
    activeSock = null;
    await cleanupSocket(oldSock);

    isRestarting = false;
    startBot().catch((err) => {
      logEvent('WARN', `خطأ أثناء إعادة التشغيل: ${err.message}`);
      scheduleRestart('محاولة إعادة تشغيل بعد فشل', 8000);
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

  let version = [2, 3000, 1020000000];
  try {
    const latest = await fetchLatestBaileysVersion();
    if (latest?.version) {
      version = latest.version;
    }
  } catch (_) {}

  const sock = makeWASocket({
    version,
    logger: pino({ level: 'silent' }),
    printQRInTerminal: false,
    auth: state,
    browser: Browsers.ubuntu('Chrome'),
    markOnlineOnConnect: false,
    syncFullHistory: false,
    keepAliveIntervalMs: 30000,
    connectTimeoutMs: 60000,
    defaultQueryTimeoutMs: 60000,
    retryRequestDelayMs: 500,
    getMessage: async () => undefined
  });

  activeSock = sock;
  let pairingRequested = false;

  const triggerPairingCode = async () => {
    if (pairingRequested || sock.authState.creds.registered) return;
    pairingRequested = true;

    const cleanPhone = (config.botPhoneNumber || '').replace(/\D/g, '');
    if (!cleanPhone || cleanPhone.includes('X') || cleanPhone.length < 8) {
      logEvent('WARN', 'يرجى ضبط رقم البوت الصحيح في ملف config.js قبل طلب رمز الاقتران.');
      return;
    }

    try {
      await new Promise((r) => setTimeout(r, 2500));
      if (!activeSock || activeSock !== sock || sock.authState.creds.registered) return;
      const code = await sock.requestPairingCode(cleanPhone);
      const formattedCode = code?.match(/.{1,4}/g)?.join('-') || code;
      logEvent('PAIR', `رمز الاقتران للرقم (${cleanPhone}): [ ${formattedCode} ]`);
      console.log(`\n========================================`);
      console.log(`   رمز الاقتران (Pairing Code): ${formattedCode}`);
      console.log(`   أدخله في واتساب: الأجهزة المرتبطة > ربط جهاز > الربط برقم الهاتف`);
      console.log(`========================================\n`);
    } catch (err) {
      pairingRequested = false;
      logEvent('WARN', `فشل طلب رمز الاقتران: ${err.message}`);
    }
  };

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', (update) => {
    if (activeSock !== sock) return;
    const { connection, lastDisconnect } = update;

    if ((connection === 'connecting' || connection === 'open') && !sock.authState.creds.registered) {
      triggerPairingCode();
    }

    if (connection === 'open') {
      isSocketOpen = true;
      isRestarting = false;
      reconnectAttempts = 0;
      logEvent('ONLINE', `الدرع الأحمر متصل ويعمل.`);
    } else if (connection === 'close') {
      isSocketOpen = false;
      const statusCode =
        lastDisconnect?.error?.output?.statusCode ||
        lastDisconnect?.error?.data?.statusCode ||
        lastDisconnect?.error?.code;

      if (statusCode === 405) {
        logEvent('WARN', 'خطأ 405 أثناء الربط: قد يكون بسبب إصدار Baileys أو رقم الهاتف أو تقييد مؤقت من واتساب.');
        return;
      }

      const isLoggedOut =
        statusCode === DisconnectReason.loggedOut ||
        statusCode === 401;

      if (!isLoggedOut) {
        scheduleRestart(`انقطاع الاتصال (رمز: ${statusCode || 'شبكة'})`, 5000);
      } else {
        logEvent('WARN', `تم تسجيل الخروج من الجلسة (loggedOut). أعد الربط من الأجهزة المرتبطة.`);
      }
    }
  });

  sock.ev.on('messages.upsert', ({ messages, type }) => {
    if (activeSock !== sock) return;
    if (!['notify', 'append'].includes(type) || !Array.isArray(messages)) return;

    for (const msg of messages) {
      handleIncomingMessage(sock, msg, logEvent).catch(() => {});
    }
  });

  sock.ev.on('group-participants.update', (update) => {
    if (activeSock !== sock) return;
    handleGroupParticipantsUpdate(sock, update, logEvent).catch(() => {});
  });

  sock.ev.on('group.join-request', (requestEvent) => {
    if (activeSock !== sock) return;
    handleGroupJoinRequest(sock, requestEvent, logEvent).catch(() => {});
  });
}

// تنظيف دوري كل 10 دقائق للذاكرة والكاش بشكل خفيف دون ضغط على المعالج
setInterval(() => {
  try {
    if (typeof clearCaches === 'function') {
      clearCaches();
    }
    logEvent('CLEAN', 'تنظيف دوري كل 10 دقائق مكتمل.');
  } catch (_) {}
}, 10 * 60 * 1000);

process.on('uncaughtException', (err) => {
  if (isSignalSessionNoise([err?.message || ''])) return;
  logEvent('WARN', `خطأ غير متوقع: ${err.message}`);
  scheduleRestart('تعافي من خطأ غير متوقع', 6000);
});

process.on('unhandledRejection', (reason) => {
  const msg = reason?.message || String(reason || '');
  if (isSignalSessionNoise([msg])) return;
});

startBot().catch((err) => {
  logEvent('WARN', `خطأ فادح أثناء التشغيل: ${err.message}`);
  scheduleRestart('إعادة تشغيل بعد خطأ بدء التشغيل', 8000);
});
