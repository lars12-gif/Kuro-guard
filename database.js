const fs = require('fs');
const path = require('path');

const DB_PATH = path.join(__dirname, 'db.json');

const defaultData = {
  // خريطة القروبات المنصبة: { [groupJid]: { installedAt, detectorMode: 'kick' | 'warn', killerEnabled: true } }
  groups: {}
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
      groups: parsed.groups || {}
    };
  } catch (err) {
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
        detectorMode: 'kick', // 'kick' = طرد وإنذار | 'warn' = تنبيه فقط بدون طرد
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
  }
};
