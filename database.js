const fs = require('fs');
const path = require('path');

const DB_PATH = path.join(__dirname, 'db.json');

const defaultData = {
  groups: {},
  // قائمة الأرقام المؤبدة المخزنة كأرقام دولية نظيفة (مثال: "984829387399")
  eternals: []
};

function loadDB() {
  try {
    if (!fs.existsSync(DB_PATH)) {
      fs.writeFileSync(DB_PATH, JSON.stringify(defaultData, null, 2));
      return JSON.parse(JSON.stringify(defaultData));
    }
    const raw = fs.readFileSync(DB_PATH, 'utf8');
    const parsed = JSON.parse(raw);
    return {
      groups: parsed.groups || {},
      eternals: Array.isArray(parsed.eternals) ? parsed.eternals : []
    };
  } catch (_) {
    return JSON.parse(JSON.stringify(defaultData));
  }
}

function saveDB(data) {
  try {
    fs.writeFileSync(DB_PATH, JSON.stringify(data, null, 2));
  } catch (err) {
    console.error('[DB ERROR] فشل حفظ قاعدة البيانات:', err.message);
  }
}

const db = loadDB();

module.exports = {
  db,
  saveDB,
  isGroupInstalled(jid) {
    return Boolean(db.groups[jid]);
  },
  installGroup(jid) {
    if (!db.groups[jid]) {
      db.groups[jid] = {
        installedAt: new Date().toISOString(),
        detectorMode: 'kick',
        killerEnabled: true
      };
      saveDB(db);
      return true;
    }
    return false;
  },
  uninstallGroup(jid) {
    if (db.groups[jid]) {
      delete db.groups[jid];
      saveDB(db);
      return true;
    }
    return false;
  },
  getGroupConfig(jid) {
    return db.groups[jid] || null;
  },
  setDetectorMode(jid, mode) {
    if (!db.groups[jid]) return false;
    db.groups[jid].detectorMode = mode;
    saveDB(db);
    return true;
  },
  getInstalledGroups() {
    return Object.keys(db.groups);
  },
  addEternals(numbers = []) {
    const existing = new Set(db.eternals);
    const added = [];
    for (const rawNum of numbers) {
      const clean = String(rawNum || '').replace(/\D/g, '');
      if (clean.length >= 7 && !existing.has(clean)) {
        existing.add(clean);
        db.eternals.push(clean);
        added.push(clean);
      }
    }
    if (added.length > 0) {
      saveDB(db);
    }
    return added;
  },
  isEternal(num) {
    const clean = String(num || '').replace(/\D/g, '');
    if (!clean) return false;
    return db.eternals.includes(clean);
  },
  getEternalsCount() {
    return db.eternals.length;
  }
};
