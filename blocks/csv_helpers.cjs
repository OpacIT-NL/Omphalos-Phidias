'use strict';

const MAX_CSV_LENGTH = 10_000_000;
const MAX_CELLS = 1_000_000;

function yes(value, fallback = true) {
  if (value === undefined || value === null || value === '') return fallback;
  return value === true || String(value).trim().toLowerCase() === 'yes';
}

function character(value, name, fallback, allowEmpty = false) {
  value = value === undefined || value === null ? fallback : String(value);
  const aliases = { '\\t': '\t', tab: '\t' };
  value = aliases[value.toLowerCase()] ?? value;
  if (allowEmpty && value === '') return '';
  if ([...value].length !== 1 || /[\r\n]/.test(value)) throw new Error(`${name} must be one character${allowEmpty ? ' or blank' : ''}`);
  return value;
}

function csvOptions(options = {}) {
  const delimiter = character(options.delimiter, 'Delimiter / Column Separator', ',');
  const quote = character(options.field_quote, 'Field Quote', '"');
  const comment = character(options.comment_symbol, 'Comment Symbol', '#', true);
  if (delimiter === quote) throw new Error('Delimiter / Column Separator and Field Quote must be different');
  if (comment && (comment === delimiter || comment === quote)) throw new Error('Comment Symbol must differ from the delimiter and field quote');
  return {
    header: yes(options.header_row),
    delimiter,
    quote,
    comment,
    dynamicTypes: yes(options.dynamic_types)
  };
}

function parseRecords(source, settings) {
  if (typeof source !== 'string') throw new Error('CSV input must be text');
  if (source.length > MAX_CSV_LENGTH) throw new Error('CSV input exceeds 10 MB');
  if (source.charCodeAt(0) === 0xFEFF) source = source.slice(1);

  const rows = [];
  let row = [], field = '', quoted = false, inQuotes = false, afterQuote = false;
  let recordHadDelimiter = false, recordStarted = false, leadingWhitespace = true, commentLine = false, cells = 0;

  const pushField = () => {
    row.push({ value: field, quoted });
    field = '';
    quoted = false;
    afterQuote = false;
    if (++cells > MAX_CELLS) throw new Error('CSV input exceeds 1,000,000 fields');
  };
  const finishRecord = () => {
    pushField();
    const blank = row.length === 1 && !row[0].quoted && !recordHadDelimiter && row[0].value.trim() === '';
    if (!blank) rows.push(row);
    row = [];
    recordHadDelimiter = false;
    recordStarted = false;
    leadingWhitespace = true;
  };
  const resetComment = () => {
    row = [];
    field = '';
    quoted = false;
    inQuotes = false;
    afterQuote = false;
    recordHadDelimiter = false;
    recordStarted = false;
    leadingWhitespace = true;
    commentLine = false;
  };

  for (let index = 0; index < source.length; index++) {
    const current = source[index];

    if (commentLine) {
      if (current === '\r' && source[index + 1] === '\n') index++;
      if (current === '\r' || current === '\n') resetComment();
      continue;
    }

    if (inQuotes) {
      if (current === settings.quote) {
        if (source[index + 1] === settings.quote) {
          field += settings.quote;
          index++;
        } else {
          inQuotes = false;
          afterQuote = true;
        }
      } else if (current === '\r' && source[index + 1] === '\n') {
        field += '\n';
        index++;
      } else {
        field += current;
      }
      continue;
    }

    if (settings.comment && row.length === 0 && leadingWhitespace && current === settings.comment) {
      commentLine = true;
      field = '';
      continue;
    }
    if (afterQuote) {
      if (current === settings.delimiter) {
        pushField();
        recordHadDelimiter = true;
        leadingWhitespace = false;
        continue;
      }
      if (current === '\r' || current === '\n') {
        if (current === '\r' && source[index + 1] === '\n') index++;
        finishRecord();
        continue;
      }
      if (/^[\t ]$/.test(current)) continue;
      throw new Error(`Unexpected character after a closing quote at character ${index + 1}`);
    }
    if (current === settings.quote && field === '') {
      quoted = true;
      inQuotes = true;
      recordStarted = true;
      leadingWhitespace = false;
      continue;
    }
    if (current === settings.delimiter) {
      pushField();
      recordHadDelimiter = true;
      recordStarted = true;
      leadingWhitespace = false;
      continue;
    }
    if (current === '\r' || current === '\n') {
      if (current === '\r' && source[index + 1] === '\n') index++;
      finishRecord();
      continue;
    }
    field += current;
    recordStarted = true;
    if (!/^[\t ]$/.test(current)) leadingWhitespace = false;
  }

  if (inQuotes) throw new Error('CSV input contains an unclosed quoted field');
  if (!commentLine && (recordStarted || row.length || field !== '' || recordHadDelimiter || quoted)) finishRecord();
  return rows;
}

function dynamicValue(cell, enabled) {
  if (!enabled) return cell.value;
  const trimmed = cell.value.trim();
  if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
    try {
      const value = JSON.parse(trimmed);
      if (value && typeof value === 'object') return value;
    } catch {}
  }
  if (cell.quoted) return cell.value;
  if (/^true$/i.test(trimmed)) return true;
  if (/^false$/i.test(trimmed)) return false;
  if (/^null$/i.test(trimmed)) return null;
  if (/^[+-]?(?:(?:\d+(?:\.\d*)?)|(?:\.\d+))(?:e[+-]?\d+)?$/i.test(trimmed)) {
    const value = Number(trimmed);
    if (Number.isFinite(value)) return value;
  }
  return cell.value;
}

function uniqueHeaders(headerCells, width) {
  const headers = [], used = new Set();
  for (let index = 0; index < width; index++) {
    const original = String(headerCells[index]?.value ?? '').trim();
    const base = original || `column_${index + 1}`;
    let name = base, suffix = 2;
    while (used.has(name)) name = `${base}_${suffix++}`;
    used.add(name);
    headers.push(name);
  }
  return headers;
}

function csvToJSON(source, options = {}) {
  const settings = csvOptions(options);
  const records = parseRecords(source, settings);
  if (!records.length) return [];
  if (!settings.header) return records.map(row => row.map(cell => dynamicValue(cell, settings.dynamicTypes)));

  const dataRows = records.slice(1);
  let width = records[0].length;
  for (const row of dataRows) width = Math.max(width, row.length);
  const headers = uniqueHeaders(records[0], width);
  return dataRows.map(row => {
    const object = {};
    for (let index = 0; index < headers.length; index++) {
      Object.defineProperty(object, headers[index], {
        value: dynamicValue(row[index] || { value: '', quoted: false }, settings.dynamicTypes),
        enumerable: true,
        configurable: true,
        writable: true
      });
    }
    return object;
  });
}

function parseJSONInput(value) {
  if (typeof value === 'string') {
    try { value = JSON.parse(value); }
    catch { throw new Error('JSON input must contain valid JSON text, an object, or a list'); }
  }
  if (Array.isArray(value)) return value;
  if (value && typeof value === 'object') return [value];
  throw new Error('JSON input must contain valid JSON text, an object, or a list');
}

function normalizeJSONRows(value) {
  const input = parseJSONInput(value);
  if (!input.length) return { columns: [], rows: [], kind: 'empty' };
  const objectRows = input.every(item => item && typeof item === 'object' && !Array.isArray(item));
  const arrayRows = input.every(Array.isArray);
  if (objectRows) {
    const columns = [], seen = new Set();
    for (const row of input) for (const key of Object.keys(row)) if (!seen.has(key)) {
      seen.add(key);
      columns.push(key);
    }
    return { columns, rows: input.map(row => columns.map(column => row[column])), kind: 'object' };
  }
  if (arrayRows) {
    let width = 0;
    for (const row of input) width = Math.max(width, row.length);
    return { columns: Array.from({ length: width }, (_, index) => `column_${index + 1}`), rows: input, kind: 'array' };
  }
  if (input.every(item => item === null || typeof item !== 'object')) {
    return { columns: ['value'], rows: input.map(item => [item]), kind: 'value' };
  }
  throw new Error('JSON list must contain only objects, only lists, or only primitive values');
}

function serializedValue(value, dynamicTypes) {
  if (value === undefined) return { text: '', forceQuote: false };
  if (value === null) return { text: dynamicTypes ? 'null' : '', forceQuote: false };
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('JSON contains a non-finite number');
    return { text: String(value), forceQuote: false };
  }
  if (typeof value === 'boolean') return { text: value ? 'true' : 'false', forceQuote: false };
  if (typeof value === 'object') return { text: JSON.stringify(value), forceQuote: true };
  const text = String(value);
  const inferred = dynamicValue({ value: text, quoted: false }, dynamicTypes);
  return { text, forceQuote: dynamicTypes && typeof inferred !== 'string' };
}

function encodeField(value, settings, firstColumn = false, forceQuote = false) {
  const text = String(value);
  const commentRisk = firstColumn && settings.comment && text.trimStart().startsWith(settings.comment);
  const quote = forceQuote || commentRisk || text.includes(settings.delimiter) || text.includes(settings.quote) || /[\r\n]/.test(text) || text.trim() !== text;
  if (!quote) return text;
  return settings.quote + text.split(settings.quote).join(settings.quote + settings.quote) + settings.quote;
}

function jsonToCSV(value, options = {}) {
  const settings = csvOptions(options);
  const normalized = normalizeJSONRows(value);
  if (!normalized.rows.length && !normalized.columns.length) return '';
  const output = [];
  if (settings.header) output.push(normalized.columns.map((column, index) => encodeField(column, settings, index === 0)).join(settings.delimiter));
  for (const row of normalized.rows) {
    output.push(normalized.columns.map((_, index) => {
      const serialized = serializedValue(row[index], settings.dynamicTypes);
      return encodeField(serialized.text, settings, index === 0, serialized.forceQuote);
    }).join(settings.delimiter));
  }
  return output.join('\r\n');
}

module.exports = {
  csvOptions,
  parseRecords,
  dynamicValue,
  csvToJSON,
  jsonToCSV,
  normalizeJSONRows,
  encodeField
};

