'use strict';

const { csvToJSON } = require('./csv_helpers.cjs');

const fields = [
  { key: 'header_row', label: 'Header Row', type: 'select', choices: ['Yes', 'No'], default: 'Yes' },
  { key: 'delimiter', label: 'Delimiter / Column Separator', type: 'text', default: ',' },
  { key: 'field_quote', label: 'Field Quote', type: 'text', default: '"' },
  { key: 'comment_symbol', label: 'Comment Symbol (blank = disabled)', type: 'text', default: '#' },
  { key: 'dynamic_types', label: 'Dynamic Types', type: 'select', choices: ['Yes', 'No'], default: 'Yes' }
];

module.exports = {
  type: 'convert_csv_to_json',
  name: 'Convert CSV to JSON',
  category: 'Data',
  description: 'Parses CSV text into JSON objects or lists with configurable headers, separators, quoting, comments, and value types.',
  inputPorts: [
    { id: 'action', name: 'Action', kind: 'action', types: [] },
    { id: 'csv', name: 'CSV', kind: 'value', types: ['text'], required: true }
  ],
  fields,
  outputs: ['success', 'error'],
  outputPorts: [
    { id: 'success', name: 'Success', kind: 'action', types: [] },
    { id: 'error', name: 'Error', kind: 'action', types: [] },
    { id: 'json', name: 'JSON', kind: 'value', types: ['list'] },
    { id: 'json_text', name: 'JSON Text', kind: 'value', types: ['text'] },
    { id: 'error_message', name: 'Error Message', kind: 'value', types: ['text'] }
  ],
  async execute(_ctx, options, inputs, setOutput) {
    try {
      const result = csvToJSON(inputs.csv, options);
      setOutput('json', result);
      setOutput('json_text', JSON.stringify(result));
      setOutput('error_message', '');
      return 'success';
    } catch (error) {
      setOutput('json', []);
      setOutput('json_text', '');
      setOutput('error_message', error.message);
      return 'error';
    }
  },
  csvToJSON
};

