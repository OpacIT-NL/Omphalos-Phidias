'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const csvBlock = require('../blocks/convert_csv_to_json');
const jsonBlock = require('../blocks/convert_json_to_csv');
const { csvToJSON, jsonToCSV } = require('../blocks/csv_helpers.cjs');

const options = overrides => ({
  header_row: 'Yes',
  delimiter: ',',
  field_quote: '"',
  comment_symbol: '#',
  dynamic_types: 'Yes',
  ...overrides
});

test('CSV conversion blocks expose matching configurable options and typed ports', () => {
  for (const block of [csvBlock, jsonBlock]) {
    assert.deepEqual(block.fields.map(field => field.key), ['header_row', 'delimiter', 'field_quote', 'comment_symbol', 'dynamic_types']);
    assert.deepEqual(block.outputs, ['success', 'error']);
    assert.ok(block.outputPorts.some(port => port.id === 'error_message'));
  }
  assert.deepEqual(csvBlock.inputPorts.map(port => port.id), ['action', 'csv']);
  assert.deepEqual(jsonBlock.inputPorts.map(port => port.id), ['action', 'json']);
});

test('Convert CSV to JSON handles headers, comments, quotes, multiline fields, and dynamic types', () => {
  const csv = '\uFEFF# generated file\r\nName,Age,Active,Code,Notes,Nothing\r\n"Doe, Jane",42,true,"001","Line 1\r\nLine 2",null\r\n"Quote ""Test""",3.5,false,text,ok,NULL';
  assert.deepEqual(csvToJSON(csv, options()), [
    { Name: 'Doe, Jane', Age: 42, Active: true, Code: '001', Notes: 'Line 1\nLine 2', Nothing: null },
    { Name: 'Quote "Test"', Age: 3.5, Active: false, Code: 'text', Notes: 'ok', Nothing: null }
  ]);
});

test('Convert CSV to JSON supports no header, custom separators and quotes, and disabled dynamic types', () => {
  const result = csvToJSON("'one;two';2;true\nplain;003;false", options({
    header_row: 'No', delimiter: ';', field_quote: "'", comment_symbol: '', dynamic_types: 'No'
  }));
  assert.deepEqual(result, [['one;two', '2', 'true'], ['plain', '003', 'false']]);
});

test('Convert CSV to JSON creates safe unique names for blank and duplicate headers', () => {
  const result = csvToJSON('Name,,Name,__proto__\nA,B,C,safe', options({ dynamic_types: 'No' }));
  const expected = { Name: 'A', column_2: 'B', Name_2: 'C' };
  Object.defineProperty(expected, '__proto__', { value: 'safe', enumerable: true, configurable: true, writable: true });
  assert.deepEqual(result, [expected]);
  assert.equal(Object.getPrototypeOf(result[0]), Object.prototype);
  assert.equal(Object.hasOwn(result[0], '__proto__'), true);
});

test('Convert JSON to CSV preserves JSON types and text-like identifiers on a round trip', () => {
  const input = [
    { ID: '001', Name: 'Doe, Jane', Active: true, Count: 2, Empty: null, Nested: { value: 1 } },
    { ID: 'false', Name: 'Quote "Test"', Active: false, Count: 3.5, Empty: null, Nested: ['a', 'b'] }
  ];
  const csv = jsonToCSV(input, options());
  assert.match(csv, /"001"/);
  assert.match(csv, /"false"/);
  assert.deepEqual(csvToJSON(csv, options()), input);
});

test('Convert JSON to CSV supports array rows, no header, tab separators, and custom quotes', () => {
  const csv = jsonToCSV([['one\ttwo', 2], ['#comment-like', false]], options({
    header_row: 'No', delimiter: '\\t', field_quote: "'", comment_symbol: '#'
  }));
  assert.equal(csv, "'one\ttwo'\t2\r\n'#comment-like'\tfalse");
  assert.deepEqual(csvToJSON(csv, options({
    header_row: 'No', delimiter: '\\t', field_quote: "'", comment_symbol: '#'
  })), [['one\ttwo', 2], ['#comment-like', false]]);
});

test('CSV conversion blocks report malformed input through the error branch', async () => {
  const csvOutputs = {};
  const csvAction = await csvBlock.execute({}, options(), { csv: 'Name\n"unfinished' }, (name, value) => { csvOutputs[name] = value; });
  assert.equal(csvAction, 'error');
  assert.deepEqual(csvOutputs.json, []);
  assert.match(csvOutputs.error_message, /unclosed quoted field/);

  const jsonOutputs = {};
  const jsonAction = await jsonBlock.execute({}, options(), { json: '{invalid' }, (name, value) => { jsonOutputs[name] = value; });
  assert.equal(jsonAction, 'error');
  assert.equal(jsonOutputs.csv, '');
  assert.match(jsonOutputs.error_message, /valid JSON/);
});

