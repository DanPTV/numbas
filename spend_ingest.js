// ============================================================
// PTV MARKETING SPEND ATTRIBUTION — spend_ingest
// Header-driven, schema-tolerant parsing of the two Phase 3 ingestion
// paths (spec §7.1): a monday XLSX/CSV export (shaped like the Phase 1
// migration workbook's columns) as the manual fallback, and a raw JSON
// contract payload (paste or file) for when the monday API/MCP pull is
// wired up. Pure data-shaping — no fetch, no DOM beyond what the caller
// already parsed into a row array. Runs in Node (tests) and the browser.
// ============================================================

(function (root, factory) {
  var mod = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = mod;
  if (root) root.SpendIngest = mod;
})(typeof window !== 'undefined' ? window : (typeof globalThis !== 'undefined' ? globalThis : null), function () {
  'use strict';

  // Canonical CostLine field -> known column header variants. Matched
  // case-insensitively after trimming and whitespace collapse, same
  // synonym-dictionary approach as the existing Dynamics ingestion.
  var HEADER_SYNONYMS = {
    primary_region: ['Primary Region', 'Region'],
    quarter: ['Quarter'],
    description: ['Description'],
    category: ['Category'],
    source_category: ['Source Category'],
    supplier: ['Supplier'],
    planned_eur: ['Planned (EUR)', 'Planned'],
    actual_eur: ['Actual (EUR)', 'Actual'],
    invoice_ref: ['Invoice Ref'],
    entered_by: ['Entered By'],
    approval: ['Approval'],
    spend_status: ['Spend Status', 'Status'],
    currency_flag: ['Currency Flag'],
    campaign_code_raw: ['Campaign Code (raw)', 'Campaign Code'],
    confidence_tier_hint: ['Confidence Tier hint', 'Confidence Tier'],
    needs_reassign: ['Needs Reassign'],
    needs_monthly_review: ['Needs Monthly Review'],
    linter_status: ['Linter Status'],
    linter_detail: ['Linter Detail']
  };

  var REQUIRED_FIELDS = ['primary_region', 'quarter', 'description', 'category', 'supplier', 'planned_eur'];

  // Migration-era placeholder values that predate the Phase 2 contract's
  // closed lists — normalized here rather than rejected, same choice made
  // when baking spend_data.js from the migration workbook.
  var REGION_NORMALIZE = { NORDICS: 'Nordics', NORDIC: 'Nordics' };
  var APPROVAL_NORMALIZE = { 'assign status': null, 'n/a': null, '': null };

  function normHeader(h) {
    return String(h == null ? '' : h).toLowerCase().trim().replace(/\s+/g, ' ');
  }

  function resolveHeaders(headers) {
    var map = {};
    headers.forEach(function (h, i) {
      var nh = normHeader(h);
      Object.keys(HEADER_SYNONYMS).forEach(function (field) {
        if (map[field] !== undefined) return;
        var variants = HEADER_SYNONYMS[field].map(normHeader);
        if (variants.indexOf(nh) >= 0) map[field] = i;
      });
    });
    return map;
  }

  function findHeaderRow(rows) {
    for (var i = 0; i < Math.min(rows.length, 10); i++) {
      var nh = (rows[i] || []).map(normHeader);
      if (nh.indexOf('primary region') >= 0 && nh.indexOf('quarter') >= 0) return i;
    }
    return -1;
  }

  function truthy(v) {
    if (v === true) return true;
    if (typeof v === 'number') return v !== 0;
    if (typeof v === 'string') return /^(true|yes|y|1)$/i.test(v.trim());
    return false;
  }

  function numOrNull(v) {
    if (v === undefined || v === null || v === '') return null;
    var n = Number(v);
    return isNaN(n) ? null : n;
  }

  function rowsToCostLines(rows, map, opts) {
    opts = opts || {};
    var idPrefix = opts.idPrefix || 'ING';
    var lines = [];
    rows.forEach(function (row, i) {
      if (!row || row.every(function (c) { return c === null || c === undefined || c === ''; })) return;
      function cell(field) { return map[field] !== undefined ? row[map[field]] : undefined; }

      var regionRaw = cell('primary_region');
      var region = REGION_NORMALIZE[String(regionRaw || '').toUpperCase()] || regionRaw || null;

      var approvalRaw = cell('approval');
      var approvalKey = String(approvalRaw == null ? '' : approvalRaw).toLowerCase().trim();
      var approval = Object.prototype.hasOwnProperty.call(APPROVAL_NORMALIZE, approvalKey)
        ? APPROVAL_NORMALIZE[approvalKey] : (approvalRaw || null);

      var currencyFlag = cell('currency_flag');
      var currencyVerified = currencyFlag == null ? true : !/unverified/i.test(String(currencyFlag));

      var linterStatus = cell('linter_status') || null;
      var code = cell('campaign_code_raw');
      // A Rule-1 failure carries allocations: [] even when a raw code string
      // was entered (Phase2 §1) — the string stays visible via linter_detail.
      var allocations = (code && linterStatus !== 'Fix me')
        ? [{ campaign_code: String(code), weight_pct: 100.0, weight_is_default: true }]
        : [];

      lines.push({
        line_id: idPrefix + '-' + (i + 1),
        primary_region: region,
        quarter: cell('quarter') || null,
        description: cell('description') || '',
        category: cell('category') || null,
        source_category: cell('source_category') || null,
        supplier: cell('supplier') || null,
        planned_eur: numOrNull(cell('planned_eur')),
        actual_eur: numOrNull(cell('actual_eur')),
        invoice_ref: cell('invoice_ref') != null ? String(cell('invoice_ref')) : null,
        entered_by: cell('entered_by') || null,
        approval: approval,
        spend_status: cell('spend_status') || null,
        spend_status_derived: true,
        currency_verified: currencyVerified,
        confidence_tier: cell('confidence_tier_hint') || null,
        tier_reason: null,
        linter_status: linterStatus || (code ? 'OK' : 'Fix me'),
        linter_detail: cell('linter_detail') || (code ? '' : 'no campaign code present'),
        needs_monthly_review: truthy(cell('needs_monthly_review')),
        needs_reassign: truthy(cell('needs_reassign')),
        allocations: allocations
      });
    });
    return lines;
  }

  // rows: array-of-arrays (e.g. XLSX.utils.sheet_to_json(ws, {header:1})).
  function parseWorkbookRows(rows, opts) {
    var headerIdx = findHeaderRow(rows);
    if (headerIdx < 0) {
      return { error: 'No header row found (expected columns like "Primary Region", "Quarter").' };
    }
    var headers = (rows[headerIdx] || []).map(function (h) { return h == null ? '' : String(h); });
    var map = resolveHeaders(headers);
    var missing = REQUIRED_FIELDS.filter(function (f) { return map[f] === undefined; });
    if (missing.length) {
      return { error: 'Missing required columns: ' + missing.join(', '), map: map, headers: headers };
    }
    var lines = rowsToCostLines(rows.slice(headerIdx + 1), map, opts);
    return { lines: lines, headerIdx: headerIdx, map: map };
  }

  function wrapContract(lines, source) {
    return {
      contract_version: '1.0',
      extracted_at: new Date().toISOString(),
      source: source || 'monday-export',
      cost_lines: lines
    };
  }

  // text: raw JSON, either a full contract payload ({contract_version,
  // cost_lines:[...]}) or a bare array of CostLine objects.
  function parseJsonPayload(text) {
    var obj;
    try { obj = JSON.parse(text); } catch (e) { return { error: 'Invalid JSON: ' + e.message }; }
    if (Array.isArray(obj)) obj = wrapContract(obj, 'json-paste');
    if (!obj || !Array.isArray(obj.cost_lines)) {
      return { error: 'JSON must be a contract payload ({cost_lines:[...]}) or a bare array of CostLines.' };
    }
    return { payload: obj };
  }

  return {
    HEADER_SYNONYMS: HEADER_SYNONYMS,
    REQUIRED_FIELDS: REQUIRED_FIELDS,
    normHeader: normHeader,
    resolveHeaders: resolveHeaders,
    findHeaderRow: findHeaderRow,
    rowsToCostLines: rowsToCostLines,
    parseWorkbookRows: parseWorkbookRows,
    wrapContract: wrapContract,
    parseJsonPayload: parseJsonPayload
  };
});
