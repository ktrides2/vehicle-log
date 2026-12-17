// Vehicle log sync. Paste into Extensions > Apps Script of the clean sheet.
// Run setup() once, then deploy as a web app (Execute as: Me, Access: Anyone).
// The passcode is stored in Script Properties, never in the app's public code.

const TABLES = {
  vehicles:  { tab: 'Vehicles',  cols: { name:'Vehicle', full:'Full name', year:'Year', vin:'VIN', miles:'Latest miles', hours:'Latest hours', read:'Reading date' } },
  specs:     { tab: 'Specs',     cols: { vehicle:'Vehicle', item:'Item', value:'Value', notes:'Notes', job:'Show with job' } },
  log:       { tab: 'Log',       cols: { vehicle:'Vehicle', date:'Date', job:'Job', miles:'Miles', hours:'Hours', notes:'Notes' } },
  intervals: { tab: 'Intervals', cols: { vehicle:'Vehicle', job:'Job', everyMiles:'Every miles', everyMonths:'Every months', source:'Source', snoozeDate:'Hidden until date', snoozeMiles:'Hidden until miles' } },
  links:     { tab: 'Links',     cols: { vehicle:'Vehicle', title:'Title', url:'URL', notes:'Notes' } },
  photos:    { tab: 'Photos',    cols: { parent:'Attached to', file:'Drive file', added:'Added' } }
};

function setup() {
  const ss = SpreadsheetApp.getActive();
  Object.keys(TABLES).forEach(function (name) { prepare_(ss, TABLES[name]); });
  const props = PropertiesService.getScriptProperties();
  let key = props.getProperty('KEY');
  if (!key) {
    key = Utilities.getUuid().replace(/-/g, '').slice(0, 16);
    props.setProperty('KEY', key);
  }
  folder_();
  Logger.log('Your app passcode: ' + key);
}

function prepare_(ss, def) {
  const sheet = ss.getSheetByName(def.tab) || ss.insertSheet(def.tab);
  const wanted = Object.keys(def.cols).map(function (k) { return def.cols[k]; }).concat(['ID']);
  const width = Math.max(sheet.getLastColumn(), 1);
  const head = sheet.getRange(1, 1, 1, width).getValues()[0].filter(String);
  wanted.forEach(function (h) { if (head.indexOf(h) < 0) head.push(h); });
  if (sheet.getMaxColumns() < head.length) sheet.insertColumnsAfter(sheet.getMaxColumns(), head.length - sheet.getMaxColumns());
  sheet.getRange(1, 1, 1, head.length).setValues([head]).setFontWeight('bold');
  sheet.setFrozenRows(1);
  const idCol = head.indexOf('ID') + 1;
  const rows = sheet.getLastRow() - 1;
  if (rows > 0) {
    const ids = sheet.getRange(2, idCol, rows, 1).getValues();
    ids.forEach(function (r) { if (!r[0]) r[0] = Utilities.getUuid(); });
    sheet.getRange(2, idCol, rows, 1).setValues(ids);
  }
}

function folder_() {
  const props = PropertiesService.getScriptProperties();
  const id = props.getProperty('FOLDER');
  if (id) return DriveApp.getFolderById(id);
  const folder = DriveApp.createFolder('Vehicle app photos');
  props.setProperty('FOLDER', folder.getId());
  return folder;
}

function doPost(e) {
  try {
    const req = JSON.parse(e.postData.contents);
    if (req.key !== PropertiesService.getScriptProperties().getProperty('KEY')) return reply_({ error: 'Wrong passcode' });
    if (req.action === 'photo') return reply_(readPhoto_(req.id));
    const lock = LockService.getScriptLock();
    lock.waitLock(30000);
    try {
      (req.ops || []).forEach(apply_);
      SpreadsheetApp.flush();
      return reply_({ data: snapshot_() });
    } finally {
      lock.releaseLock();
    }
  } catch (err) {
    return reply_({ error: String(err) });
  }
}

function reply_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

function headers_(def) {
  return Object.keys(def.cols).map(function (k) { return def.cols[k]; }).concat(['ID']);
}

function read_(def) {
  const ss = SpreadsheetApp.getActive();
  let sheet = ss.getSheetByName(def.tab);
  // A tab or column added in a newer version of this script is created on first use.
  const have = sheet ? sheet.getRange(1, 1, 1, Math.max(sheet.getLastColumn(), 1)).getValues()[0] : [];
  if (!sheet || headers_(def).some(function (h) { return have.indexOf(h) < 0; })) {
    prepare_(ss, def);
    sheet = ss.getSheetByName(def.tab);
  }
  const values = sheet.getDataRange().getDisplayValues();
  return { sheet: sheet, head: values[0], rows: values.slice(1) };
}

function snapshot_() {
  const out = {};
  Object.keys(TABLES).forEach(function (name) {
    const def = TABLES[name], t = read_(def), idCol = t.head.indexOf('ID');
    // Rows typed straight into the sheet get an ID the first time they sync.
    t.rows.forEach(function (r, i) {
      if (!r[idCol] && r.join('')) {
        r[idCol] = Utilities.getUuid();
        t.sheet.getRange(i + 2, idCol + 1).setValue(r[idCol]);
      }
    });
    out[name] = t.rows.filter(function (r) { return r[idCol]; }).map(function (r) {
      const rec = { id: r[idCol] };
      Object.keys(def.cols).forEach(function (k) { rec[k] = r[t.head.indexOf(def.cols[k])] || ''; });
      return rec;
    });
  });
  return out;
}

function safe_(v) {
  const s = String(v == null ? '' : v);
  return /^[=+]/.test(s) ? "'" + s : s;
}

function apply_(op) {
  const def = TABLES[op.table];
  if (!def) return;
  const t = read_(def), idCol = t.head.indexOf('ID');
  let row = -1;
  for (let i = 0; i < t.rows.length; i++) if (t.rows[i][idCol] === op.id) { row = i + 2; break; }
  if (op.type === 'delete') {
    if (row > 0) {
      if (op.table === 'photos') {
        const file = t.rows[row - 2][t.head.indexOf('Drive file')];
        if (file) DriveApp.getFileById(file).setTrashed(true);
      }
      t.sheet.deleteRow(row);
    }
    return;
  }
  const fields = op.fields || {};
  if (op.table === 'photos' && op.image) {
    if (row > 0) return; // already uploaded
    const blob = Utilities.newBlob(Utilities.base64Decode(op.image), 'image/jpeg', op.id + '.jpg');
    fields.file = folder_().createFile(blob).getId();
  }
  if (row < 0) {
    row = t.sheet.getLastRow() + 1;
    if (row > t.sheet.getMaxRows()) t.sheet.insertRowsAfter(t.sheet.getMaxRows(), 1);
    t.sheet.getRange(row, idCol + 1).setValue(op.id);
  }
  Object.keys(fields).forEach(function (k) {
    if (!def.cols[k]) return;
    const cell = t.sheet.getRange(row, t.head.indexOf(def.cols[k]) + 1);
    cell.setNumberFormat('@').setValue(safe_(fields[k])); // keep "15-50" from becoming a date
  });
}

function readPhoto_(id) {
  const t = read_(TABLES.photos), idCol = t.head.indexOf('ID');
  const r = t.rows.filter(function (x) { return x[idCol] === id; })[0];
  if (!r) return { error: 'Photo not found' };
  const blob = DriveApp.getFileById(r[t.head.indexOf('Drive file')]).getBlob();
  return { image: Utilities.base64Encode(blob.getBytes()) };
}
