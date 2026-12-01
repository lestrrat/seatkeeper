'use strict';

// In-memory fakes of the Apps Script services Seatkeeper uses, plus a fake Slack Web API behind UrlFetchApp.
// Fakes implement only the methods the adapters call; any other method throws `fake: <name> not implemented`.
// Enforcement (all throwing): Sheet value writes outside the script lock, releasing the lock with unflushed writes,
// writing a string that starts with `=`, and calling UrlFetchApp.fetch while the lock is held.

const assert = require('node:assert/strict');

const DEFAULT_SPREADSHEET_ID = 'test-spreadsheet-id';
const DEFAULT_FORM_ID = 'test-form-id';
const NAME_ITEM_ID = 1001;

// Property names that Node internals (assert, util.inspect, promises) probe on arbitrary objects. Returning a
// throwing function for these would break test tooling, so they read as undefined.
const PROBED_NAMES = new Set(['then', 'toJSON', 'constructor', 'asymmetricMatch', 'nodeType', '$$typeof', 'inspect',
  'valueOf', 'toString', 'length', 'prototype', '@@__IMMUTABLE_ITERABLE__@@', '@@__IMMUTABLE_RECORD__@@']);

/**
 * Wraps `impl` so that reading a missing string property returns a function throwing
 * `fake: <name>.<prop> not implemented`. Names in `hidden` read as undefined (for feature-detection tests).
 */
function fakeObject(name, impl, hidden) {
  const hiddenSet = new Set(hidden || []);
  return new Proxy(impl, {
    get(target, prop, receiver) {
      if (typeof prop === 'symbol') return Reflect.get(target, prop, receiver);
      if (hiddenSet.has(prop)) return undefined;
      if (prop in target) return Reflect.get(target, prop, receiver);
      if (PROBED_NAMES.has(prop)) return undefined;
      return function notImplemented() {
        throw new Error('fake: ' + name + '.' + prop + ' not implemented');
      };
    },
    has(target, prop) {
      if (hiddenSet.has(prop)) return false;
      return prop in target;
    },
  });
}

function isDate(v) {
  return Object.prototype.toString.call(v) === '[object Date]';
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

function displayValue(v) {
  if (v === null || v === undefined || v === '') return '';
  if (isDate(v)) {
    return v.getUTCFullYear() + '-' + pad2(v.getUTCMonth() + 1) + '-' + pad2(v.getUTCDate()) + ' ' +
      pad2(v.getUTCHours()) + ':' + pad2(v.getUTCMinutes()) + ':' + pad2(v.getUTCSeconds());
  }
  return String(v);
}

function formatArgs(args) {
  return args.map((a) => {
    if (typeof a === 'string') return a;
    if (a instanceof Error || (a && typeof a === 'object' && typeof a.message === 'string' && 'stack' in a)) {
      return String(a.message);
    }
    if (a && typeof a === 'object') {
      try {
        return JSON.stringify(a);
      } catch (e) {
        return String(a);
      }
    }
    return String(a);
  }).join(' ');
}

function createFakeEnv(opts) {
  const options = opts || {};
  const state = {
    spreadsheets: {},
    activeSpreadsheetId: DEFAULT_SPREADSHEET_ID,
    forms: {},
    defaultFormId: DEFAULT_FORM_ID,
    properties: {},
    activeEmail: options.activeEmail === undefined ? 'owner@example.com' : options.activeEmail,
    effectiveEmail: options.effectiveEmail === undefined ? 'owner@example.com' : options.effectiveEmail,
    lock: { held: false, busy: false, busyQueue: [], attempts: [], holds: [], unflushed: 0 },
    triggers: [],
    nextTriggerId: 1,
    nextItemId: 5001,
    nextFormId: 1,
    formCreateHidden: [],
    htmlOutputs: [],
    htmlFiles: options.htmlFiles || {},
    ui: { alerts: [], responses: [], menus: [] },
    active: { sheetName: null, rowStart: 2, numRows: 1 },
    consoleLines: [],
    sleeps: [],
    flushes: 0,
    writeLog: [],
    sheetsDown: false,
    onGetResponses: null,
    slack: { users: {}, calls: [], dms: [], overrides: [], onFetch: null },
  };

  // == Spreadsheet model ==

  function checkSheetsUp() {
    if (state.sheetsDown) throw new Error('fake: Sheets unavailable');
  }

  function ensureSpreadsheet(id) {
    if (!state.spreadsheets[id]) {
      state.spreadsheets[id] = { id, url: 'https://sheets.example.com/' + id, sheets: [] };
    }
    return state.spreadsheets[id];
  }

  function findSheet(ssModel, name) {
    return ssModel.sheets.find((s) => s.name === name) || null;
  }

  // A new tab has a 1000-row grid. Ranges past the grid's last row throw (see makeRange); insertRowsAfter grows it.
  const DEFAULT_GRID_ROWS = 1000;

  function addSheet(ssModel, name) {
    const model = { name, data: [], maxRows: DEFAULT_GRID_ROWS, frozenRows: 0, numberFormats: [], protections: [],
      conditionalRules: [] };
    ssModel.sheets.push(model);
    return model;
  }

  function lastRow(model) {
    for (let r = model.data.length - 1; r >= 0; r--) {
      const row = model.data[r] || [];
      if (row.some((v) => v !== '' && v !== null && v !== undefined)) return r + 1;
    }
    return 0;
  }

  function lastColumn(model) {
    let max = 0;
    for (const row of model.data) {
      for (let c = (row || []).length - 1; c >= 0; c--) {
        if (row[c] !== '' && row[c] !== null && row[c] !== undefined) {
          if (c + 1 > max) max = c + 1;
          break;
        }
      }
    }
    return max;
  }

  function cell(model, r, c) {
    const row = model.data[r - 1];
    if (!row) return '';
    const v = row[c - 1];
    return v === undefined || v === null ? '' : v;
  }

  function storeCell(model, r, c, v) {
    while (model.data.length < r) model.data.push([]);
    const row = model.data[r - 1];
    while (row.length < c) row.push('');
    row[c - 1] = v;
  }

  function normalizeWrite(v) {
    if (typeof v === 'string') {
      if (v.startsWith('=')) throw new Error('formula injection');
      if (v.startsWith("'")) return v.slice(1);
    }
    return v === undefined || v === null ? '' : v;
  }

  function recordWrite(model, row, col, numRows, numCols) {
    checkSheetsUp();
    if (!state.lock.held) throw new Error('write without script lock');
    const w = { sheet: model.name, row, col, numRows, numCols };
    state.lock.holds[state.lock.holds.length - 1].writes.push(w);
    state.writeLog.push({ type: 'write', ...w });
    state.lock.unflushed++;
  }

  function makeRange(model, row, col, numRows, numCols) {
    if (row < 1 || col < 1 || numRows < 1 || numCols < 1) {
      throw new Error('fake: invalid range ' + [row, col, numRows, numCols].join(','));
    }
    if (row + numRows - 1 > model.maxRows) {
      throw new Error('fake: range rows ' + row + '-' + (row + numRows - 1) + ' are outside the ' + model.maxRows +
        '-row grid of sheet ' + model.name);
    }
    function read(fn) {
      checkSheetsUp();
      const out = [];
      for (let r = 0; r < numRows; r++) {
        const line = [];
        for (let c = 0; c < numCols; c++) line.push(fn(cell(model, row + r, col + c)));
        out.push(line);
      }
      return out;
    }
    return fakeObject('Range', {
      getRow: () => (checkSheetsUp(), row),
      getColumn: () => (checkSheetsUp(), col),
      getNumRows: () => (checkSheetsUp(), numRows),
      getNumColumns: () => (checkSheetsUp(), numCols),
      getValues: () => read((v) => v),
      getDisplayValues: () => read(displayValue),
      getValue: () => (checkSheetsUp(), cell(model, row, col)),
      setValues(values) {
        checkSheetsUp();
        if (!Array.isArray(values) || values.length !== numRows || values.some((l) => l.length !== numCols)) {
          throw new Error('fake: setValues dimensions do not match the range');
        }
        const normalized = values.map((line) => line.map(normalizeWrite));
        recordWrite(model, row, col, numRows, numCols);
        normalized.forEach((line, r) => line.forEach((v, c) => storeCell(model, row + r, col + c, v)));
        return this;
      },
      setValue(v) {
        checkSheetsUp();
        const n = normalizeWrite(v);
        recordWrite(model, row, col, 1, 1);
        storeCell(model, row, col, n);
        return this;
      },
      setNumberFormat(fmt) {
        checkSheetsUp();
        model.numberFormats.push({ row, col, numRows, numCols, format: fmt });
        return this;
      },
    });
  }

  function makeSheet(model, ssModel) {
    return fakeObject('Sheet', {
      getName: () => (checkSheetsUp(), model.name),
      getLastRow: () => (checkSheetsUp(), lastRow(model)),
      getLastColumn: () => (checkSheetsUp(), lastColumn(model)),
      getRange(row, col, numRows, numCols) {
        checkSheetsUp();
        return makeRange(model, row, col, numRows === undefined ? 1 : numRows, numCols === undefined ? 1 : numCols);
      },
      getDataRange() {
        checkSheetsUp();
        return makeRange(model, 1, 1, Math.max(1, lastRow(model)), Math.max(1, lastColumn(model)));
      },
      setFrozenRows(n) {
        checkSheetsUp();
        model.frozenRows = n;
        return this;
      },
      getMaxRows: () => (checkSheetsUp(), model.maxRows),
      insertRowsAfter(afterPosition, howMany) {
        checkSheetsUp();
        if (afterPosition < 1 || afterPosition > model.maxRows || howMany < 1) {
          throw new Error('fake: invalid insertRowsAfter ' + afterPosition + ',' + howMany);
        }
        if (model.data.length > afterPosition) {
          model.data.splice(afterPosition, 0, ...Array.from({ length: howMany }, () => []));
        }
        model.maxRows += howMany;
        state.writeLog.push({ type: 'insertRows', sheet: model.name, afterPosition, howMany });
        return this;
      },
      getProtections(type) {
        checkSheetsUp();
        return model.protections.filter((p) => p.type === type).map((p) => makeProtection(p));
      },
      protect() {
        checkSheetsUp();
        const p = { type: 'SHEET', warningOnly: false };
        model.protections.push(p);
        return makeProtection(p);
      },
      getConditionalFormatRules: () => (checkSheetsUp(), model.conditionalRules.map(makeConditionalRule)),
      setConditionalFormatRules(rules) {
        checkSheetsUp();
        model.conditionalRules = rules.map((r) => r.__model);
        return this;
      },
    });
  }

  function makeProtection(p) {
    const api = fakeObject('Protection', {
      setWarningOnly(v) {
        p.warningOnly = v;
        return api;
      },
    });
    return api;
  }

  function makeConditionalRule(m) {
    return fakeObject('ConditionalFormatRule', {
      __model: m,
      getBooleanCondition: () => fakeObject('BooleanCondition', {
        getCriteriaType: () => m.criteria,
        getCriteriaValues: () => m.values.slice(),
      }),
    });
  }

  function newConditionalFormatRule() {
    const m = { criteria: null, values: [], background: null, ranges: [] };
    const builder = fakeObject('ConditionalFormatRuleBuilder', {
      whenTextEqualTo(v) {
        m.criteria = 'TEXT_EQUAL_TO';
        m.values = [v];
        return builder;
      },
      setBackground(color) {
        m.background = color;
        return builder;
      },
      setRanges(ranges) {
        m.ranges = ranges.map((r) => ({ row: r.getRow(), col: r.getColumn(), numRows: r.getNumRows(),
          numCols: r.getNumColumns() }));
        return builder;
      },
      build: () => makeConditionalRule(m),
    });
    return builder;
  }

  function makeSpreadsheet(ssModel) {
    return fakeObject('Spreadsheet', {
      getId: () => (checkSheetsUp(), ssModel.id),
      getUrl: () => (checkSheetsUp(), ssModel.url),
      getSheetByName(name) {
        checkSheetsUp();
        const model = findSheet(ssModel, name);
        return model ? makeSheet(model, ssModel) : null;
      },
      getSheets: () => (checkSheetsUp(), ssModel.sheets.map((m) => makeSheet(m, ssModel))),
      insertSheet(name) {
        checkSheetsUp();
        if (findSheet(ssModel, name)) throw new Error('fake: sheet already exists: ' + name);
        return makeSheet(addSheet(ssModel, name), ssModel);
      },
    });
  }

  // == UI ==

  const Button = Object.freeze({ OK: 'OK', CANCEL: 'CANCEL', YES: 'YES', NO: 'NO', CLOSE: 'CLOSE' });
  const ButtonSet = Object.freeze({
    OK: 'BUTTONSET_OK', OK_CANCEL: 'BUTTONSET_OK_CANCEL', YES_NO: 'BUTTONSET_YES_NO',
    YES_NO_CANCEL: 'BUTTONSET_YES_NO_CANCEL',
  });
  const buttonSetValues = new Set(Object.values(ButtonSet));

  const ui = fakeObject('Ui', {
    Button,
    ButtonSet,
    // Records every alert as { args, text, buttons }; `text` joins the title/prompt strings. Returns the next queued
    // state.ui.responses entry, else NO for yes/no dialogs and OK otherwise.
    alert(...args) {
      const texts = args.filter((a) => typeof a === 'string' && !buttonSetValues.has(a));
      const buttons = args.find((a) => buttonSetValues.has(a));
      state.ui.alerts.push({ args, text: texts.join('\n'), buttons: buttons || null });
      if (state.ui.responses.length) return state.ui.responses.shift();
      return buttons === ButtonSet.YES_NO || buttons === ButtonSet.YES_NO_CANCEL ? Button.NO : Button.OK;
    },
    createMenu(name) {
      const menu = { name, items: [] };
      state.ui.menus.push(menu);
      const builder = fakeObject('Menu', {
        addItem(caption, fn) {
          menu.items.push({ caption, fn });
          return builder;
        },
        addSeparator() {
          menu.items.push({ separator: true });
          return builder;
        },
        addToUi() {
          menu.added = true;
        },
      });
      return builder;
    },
  });

  // == Globals ==

  const SpreadsheetApp = fakeObject('SpreadsheetApp', {
    openById(id) {
      checkSheetsUp();
      if (!state.spreadsheets[id]) throw new Error('fake: no spreadsheet with id ' + id);
      return makeSpreadsheet(state.spreadsheets[id]);
    },
    getActiveSpreadsheet() {
      checkSheetsUp();
      return makeSpreadsheet(ensureSpreadsheet(state.activeSpreadsheetId));
    },
    getActiveSheet() {
      checkSheetsUp();
      const ssModel = ensureSpreadsheet(state.activeSpreadsheetId);
      const model = findSheet(ssModel, state.active.sheetName) || ssModel.sheets[0];
      if (!model) throw new Error('fake: no active sheet');
      return makeSheet(model, ssModel);
    },
    getActiveRange() {
      checkSheetsUp();
      const ssModel = ensureSpreadsheet(state.activeSpreadsheetId);
      const model = findSheet(ssModel, state.active.sheetName) || ssModel.sheets[0];
      if (!model) throw new Error('fake: no active sheet');
      const width = Math.max(1, lastColumn(model));
      return makeRange(model, state.active.rowStart, 1, state.active.numRows, width);
    },
    flush() {
      checkSheetsUp();
      state.flushes++;
      state.lock.unflushed = 0;
      state.writeLog.push({ type: 'flush' });
    },
    getUi: () => (checkSheetsUp(), ui),
    ProtectionType: Object.freeze({ SHEET: 'SHEET', RANGE: 'RANGE' }),
    BooleanCriteria: Object.freeze({ TEXT_EQUAL_TO: 'TEXT_EQUAL_TO' }),
    newConditionalFormatRule: () => (checkSheetsUp(), newConditionalFormatRule()),
  });

  function makeItem(form, item) {
    return fakeObject('Item', {
      getId: () => item.id,
    });
  }

  function makeFormResponse(form, resp) {
    return fakeObject('FormResponse', {
      getId: () => resp.id,
      getTimestamp: () => new Date(resp.ms),
      getRespondentEmail: () => resp.email,
      getItemResponses: () => Object.keys(resp.answers).map((itemId) => {
        const item = form.items.find((i) => String(i.id) === String(itemId)) ||
          { id: Number(itemId), title: 'Unknown', type: 'TEXT' };
        return fakeObject('ItemResponse', {
          getItem: () => makeItem(form, item),
          getResponse: () => resp.answers[itemId],
        });
      }),
    });
  }

  // Form setters record their argument in form.settings under the setter name.
  const FORM_SETTERS = ['setTitle', 'setDescription', 'setRequireLogin', 'setEmailCollectionType', 'setCollectEmail',
    'setAllowResponseEdits', 'setLimitOneResponsePerUser', 'setShowLinkToRespondAgain', 'setPublishingSummary',
    'setConfirmationMessage'];

  function makeForm(form) {
    const api = {
      getId: () => form.id,
      getItems: () => form.items.map((i) => makeItem(form, i)),
      getResponses() {
        const snapshot = form.responses.map((r) => makeFormResponse(form, r));
        if (typeof state.onGetResponses === 'function') state.onGetResponses();
        return snapshot;
      },
      addTextItem() {
        const item = { id: state.nextItemId++, title: '', type: 'TEXT', required: false };
        form.items.push(item);
        const itemApi = fakeObject('TextItem', {
          getId: () => item.id,
          setTitle(t) {
            item.title = t;
            return itemApi;
          },
          setRequired(v) {
            item.required = v;
            return itemApi;
          },
        });
        return itemApi;
      },
      getPublishedUrl: () => 'https://forms.example.com/' + form.id + '/viewform',
      shortenFormUrl(url) {
        if (url !== 'https://forms.example.com/' + form.id + '/viewform') throw new Error('fake: unexpected URL');
        return 'https://forms.example.com/s/' + form.id;
      },
    };
    for (const name of FORM_SETTERS) {
      api[name] = function (v) {
        form.settings[name] = v;
        return proxy;
      };
    }
    const proxy = fakeObject('Form', api, form.hidden);
    return proxy;
  }

  function ensureForm(id) {
    if (!state.forms[id]) {
      state.forms[id] = { id, items: [], responses: [], settings: {}, hidden: [] };
    }
    return state.forms[id];
  }

  const FormApp = fakeObject('FormApp', {
    EmailCollectionType: Object.freeze({ DO_NOT_COLLECT: 'DO_NOT_COLLECT', VERIFIED: 'VERIFIED',
      RESPONDER_INPUT: 'RESPONDER_INPUT' }),
    openById(id) {
      if (!state.forms[id]) throw new Error('fake: no form with id ' + id);
      return makeForm(state.forms[id]);
    },
    create(title) {
      const form = ensureForm('created-form-' + state.nextFormId++);
      form.createdTitle = title;
      form.hidden = (state.formCreateHidden || []).slice();
      return makeForm(form);
    },
  });

  function makeHttpResponse(code, headers, body) {
    const text = typeof body === 'string' ? body : JSON.stringify(body);
    return fakeObject('HTTPResponse', {
      getResponseCode: () => code,
      getHeaders: () => ({ ...(headers || {}) }),
      getContentText: () => text,
    });
  }

  function headerLookup(headers, name) {
    const want = name.toLowerCase();
    for (const k of Object.keys(headers || {})) {
      if (k.toLowerCase() === want) return headers[k];
    }
    return undefined;
  }

  function defaultSlack(call) {
    if (headerLookup(call.headers, 'Authorization') !== 'Bearer ' + state.properties.SLACK_BOT_TOKEN) {
      return makeHttpResponse(200, {}, { ok: false, error: 'invalid_auth' });
    }
    const payload = call.payload || {};
    if (call.apiMethod === 'users.lookupByEmail') {
      const id = state.slack.users[String(payload.email || '').toLowerCase()];
      if (id) return makeHttpResponse(200, {}, { ok: true, user: { id } });
      return makeHttpResponse(200, {}, { ok: false, error: 'users_not_found' });
    }
    if (call.apiMethod === 'chat.postMessage') {
      state.slack.dms.push({ channel: payload.channel, text: payload.text });
      return makeHttpResponse(200, {}, { ok: true, channel: payload.channel, ts: '1.0' });
    }
    if (call.apiMethod === 'auth.test') {
      return makeHttpResponse(200, {}, { ok: true, user: 'seatkeeper' });
    }
    return makeHttpResponse(200, {}, { ok: false, error: 'unknown_method' });
  }

  const UrlFetchApp = fakeObject('UrlFetchApp', {
    fetch(url, params) {
      const p = params || {};
      const marker = '/api/';
      const at = String(url).indexOf(marker);
      const call = {
        url: String(url),
        apiMethod: at === -1 ? '' : String(url).slice(at + marker.length).split('?')[0],
        httpMethod: String(p.method || 'get').toLowerCase(),
        payload: p.payload === undefined ? undefined : (typeof p.payload === 'object' ? { ...p.payload } : p.payload),
        headers: { ...(p.headers || {}) },
        lockHeld: state.lock.held,
      };
      state.slack.calls.push(call);
      if (state.lock.held) throw new Error('slack call under lock');
      if (typeof state.slack.onFetch === 'function') state.slack.onFetch(call);
      const override = state.slack.overrides.length ? state.slack.overrides.shift() : null;
      if (override && override.throw !== undefined) throw new Error(override.throw);
      if (override && !override.default) return makeHttpResponse(override.code, override.headers, override.body);
      return defaultSlack(call);
    },
  });

  const scriptLock = fakeObject('Lock', {
    tryLock(timeoutMs) {
      if (state.lock.held) throw new Error('fake: tryLock while the lock is already held');
      let ok;
      if (state.lock.busyQueue.length) ok = !state.lock.busyQueue.shift();
      else ok = !state.lock.busy;
      state.lock.attempts.push({ timeoutMs, ok });
      if (ok) {
        state.lock.held = true;
        state.lock.unflushed = 0;
        state.lock.holds.push({ writes: [] });
      }
      return ok;
    },
    releaseLock() {
      const unflushed = state.lock.unflushed;
      state.lock.held = false;
      state.lock.unflushed = 0;
      if (unflushed > 0) throw new Error('released lock with unflushed writes');
    },
  });

  const LockService = fakeObject('LockService', { getScriptLock: () => scriptLock });

  const scriptProperties = fakeObject('Properties', {
    getProperty(key) {
      return Object.prototype.hasOwnProperty.call(state.properties, key) ? state.properties[key] : null;
    },
    setProperty(key, value) {
      state.properties[key] = String(value);
      return scriptProperties;
    },
  });

  const PropertiesService = fakeObject('PropertiesService', { getScriptProperties: () => scriptProperties });

  const Session = fakeObject('Session', {
    getActiveUser: () => fakeObject('User', { getEmail: () => state.activeEmail }),
    getEffectiveUser: () => fakeObject('User', { getEmail: () => state.effectiveEmail }),
  });

  const Utilities = fakeObject('Utilities', {
    sleep(ms) {
      state.sleeps.push(ms);
    },
  });

  function makeHtmlOutput(content) {
    const out = { content, title: null, metaTags: [] };
    state.htmlOutputs.push(out);
    const api = fakeObject('HtmlOutput', {
      setTitle(t) {
        out.title = t;
        return api;
      },
      addMetaTag(name, value) {
        out.metaTags.push({ name, value });
        return api;
      },
    });
    return api;
  }

  const HtmlService = fakeObject('HtmlService', {
    createHtmlOutput: (html) => makeHtmlOutput(String(html)),
    createTemplateFromFile(name) {
      if (!Object.prototype.hasOwnProperty.call(state.htmlFiles, name)) {
        throw new Error('fake: no HTML file ' + name);
      }
      const template = {
        evaluate() {
          const vars = {};
          for (const k of Object.keys(template)) if (k !== 'evaluate') vars[k] = template[k];
          const out = makeHtmlOutput(state.htmlFiles[name]);
          state.htmlOutputs[state.htmlOutputs.length - 1].template = name;
          state.htmlOutputs[state.htmlOutputs.length - 1].vars = vars;
          return out;
        },
      };
      return template;
    },
  });

  function makeTrigger(t) {
    return fakeObject('Trigger', {
      getUniqueId: () => t.uid,
      getHandlerFunction: () => t.handler,
    });
  }

  function triggerCreator(spec) {
    return fakeObject('TriggerBuilder', {
      create: () => makeTrigger(state.addTrigger(spec)),
    });
  }

  const ScriptApp = fakeObject('ScriptApp', {
    // Like Apps Script: only the current (effective) user's triggers for this project.
    getProjectTriggers: () => state.triggers.filter((t) => t.owner === state.effectiveEmail).map(makeTrigger),
    deleteTrigger(trigger) {
      const uid = trigger.getUniqueId();
      state.triggers = state.triggers.filter((t) => t.uid !== uid);
    },
    newTrigger(handler) {
      return fakeObject('TriggerBuilder', {
        forForm(key) {
          return fakeObject('FormTriggerBuilder', {
            onFormSubmit: () => triggerCreator({ handler, type: 'FORM_SUBMIT', sourceId: String(key) }),
          });
        },
        timeBased() {
          return fakeObject('ClockTriggerBuilder', {
            everyMinutes: (n) => triggerCreator({ handler, type: 'CLOCK', everyMinutes: n }),
          });
        },
      });
    },
  });

  function logLine(...args) {
    state.consoleLines.push(formatArgs(args));
  }

  const consoleFake = fakeObject('console', { log: logLine, info: logLine, warn: logLine, error: logLine });
  const Logger = fakeObject('Logger', { log: logLine });

  const globals = {
    SpreadsheetApp, FormApp, UrlFetchApp, Session, LockService, PropertiesService, Utilities, HtmlService,
    ScriptApp, Logger, console: consoleFake,
  };

  // == Seed helpers (bypass enforcement) ==

  state.seedSheet = function seedSheet(name, rows, spreadsheetId) {
    const ssModel = ensureSpreadsheet(spreadsheetId || state.activeSpreadsheetId);
    const model = findSheet(ssModel, name) || addSheet(ssModel, name);
    model.data = rows.map((r) => r.slice());
    model.maxRows = Math.max(model.maxRows, rows.length);
    return model;
  };

  state.sheetData = function sheetData(name, spreadsheetId) {
    const ssModel = state.spreadsheets[spreadsheetId || state.activeSpreadsheetId];
    const model = ssModel && findSheet(ssModel, name);
    return model ? model.data : null;
  };

  state.seedForm = function seedForm(id, items) {
    const form = ensureForm(id || state.defaultFormId);
    if (items) form.items = items.map((i) => ({ ...i }));
    return form;
  };

  state.seedResponse = function seedResponse(r) {
    const form = ensureForm(r.formId || state.defaultFormId);
    const answers = {};
    if (r.name !== undefined) answers[String(r.itemId || NAME_ITEM_ID)] = r.name;
    form.responses.push({ id: r.id, ms: r.ms, email: r.email, answers });
    if (r.slack !== false && r.email) state.slack.users[String(r.email).toLowerCase()] = 'U' + r.id;
    return form;
  };

  state.addTrigger = function addTrigger(t) {
    const trig = { uid: 'trigger-' + state.nextTriggerId++, owner: state.effectiveEmail, ...t };
    state.triggers.push(trig);
    return trig;
  };

  return { globals, state };
}

/** Fails if `secret` occurs in any Sheet cell, console line, Slack call URL, or Slack call payload value. */
function assertSecretAbsent(state, secret) {
  assert.ok(typeof secret === 'string' && secret.length > 0, 'assertSecretAbsent needs a non-empty secret');
  const places = [];
  for (const ss of Object.values(state.spreadsheets)) {
    for (const sheet of ss.sheets) {
      sheet.data.forEach((row, r) => (row || []).forEach((v, c) => {
        if (String(v).includes(secret)) places.push('cell ' + sheet.name + '!R' + (r + 1) + 'C' + (c + 1));
      }));
    }
  }
  state.consoleLines.forEach((line, i) => {
    if (String(line).includes(secret)) places.push('console line ' + i);
  });
  state.slack.calls.forEach((call, i) => {
    if (String(call.url).includes(secret)) places.push('slack call ' + i + ' url');
    const payload = call.payload;
    const values = payload && typeof payload === 'object' ? Object.values(payload) : [payload];
    values.forEach((v) => {
      if (v !== undefined && String(v).includes(secret)) places.push('slack call ' + i + ' payload');
    });
  });
  if (places.length) assert.fail('secret found in ' + places.slice(0, 10).join(', '));
}

module.exports = { createFakeEnv, assertSecretAbsent, fakeObject, DEFAULT_SPREADSHEET_ID, DEFAULT_FORM_ID, NAME_ITEM_ID };
