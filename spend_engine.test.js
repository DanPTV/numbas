'use strict';
var test = require('node:test');
var assert = require('node:assert/strict');
var SpendEngine = require('./spend_engine.js');
var SpendIngest = require('./spend_ingest.js');
var BAKED_SPEND_PAYLOAD = require('./spend_data.js');

function baseLine(overrides) {
  return Object.assign({
    line_id: 'T-1',
    primary_region: 'FR',
    quarter: '2026-Q2',
    description: 'test line',
    category: 'Paid Media',
    source_category: 'Advertising',
    supplier: 'Google Ireland Limited',
    planned_eur: 1000,
    actual_eur: 900,
    invoice_ref: null,
    entered_by: 'test@ptvlogistics.com',
    approval: 'Approved',
    spend_status: 'Invoiced',
    spend_status_derived: false,
    currency_verified: true,
    confidence_tier: null,
    tier_reason: null,
    linter_status: 'OK',
    linter_detail: '',
    needs_monthly_review: false,
    needs_reassign: false,
    allocations: [{ campaign_code: 'MKT-FR-CAM-DG-2604-Q2-C097', weight_pct: 100, weight_is_default: true }]
  }, overrides || {});
}

function wrap(lines) {
  return { contract_version: '1.0', extracted_at: '2026-07-09T14:00:00Z', source: 'test', cost_lines: lines };
}

// ---------------- contract validation ----------------

test('validatePayload accepts a well-formed minimal payload', function () {
  var v = SpendEngine.validatePayload(wrap([baseLine()]));
  assert.equal(v.valid, true);
  assert.deepEqual(v.errors, []);
});

test('validatePayload rejects unknown contract_version', function () {
  var p = wrap([baseLine()]);
  p.contract_version = '0.9';
  var v = SpendEngine.validatePayload(p);
  assert.equal(v.valid, false);
  assert.ok(v.errors.some(function (e) { return /contract_version/.test(e); }));
});

test('validatePayload rejects duplicate line_id', function () {
  var v = SpendEngine.validatePayload(wrap([baseLine({ line_id: 'DUP' }), baseLine({ line_id: 'DUP' })]));
  assert.equal(v.valid, false);
  assert.ok(v.errors.some(function (e) { return /duplicate line_id/.test(e); }));
});

test('validatePayload rejects allocation weights that do not sum to 100', function () {
  var line = baseLine({
    allocations: [
      { campaign_code: 'MKT-FR-CAM-DG-2604-Q2-C097', weight_pct: 60 },
      { campaign_code: 'MKT-FR-CAM-DG-2604-Q2-C098', weight_pct: 30 }
    ]
  });
  var v = SpendEngine.validatePayload(wrap([line]));
  assert.equal(v.valid, false);
  assert.ok(v.errors.some(function (e) { return /weights sum to 90/.test(e); }));
});

test('validatePayload rejects invalid category/approval/spend_status', function () {
  var v = SpendEngine.validatePayload(wrap([baseLine({ category: 'Nonsense', approval: 'Whatever', spend_status: 'Huh' })]));
  assert.equal(v.valid, false);
  assert.equal(v.errors.length, 3);
});

test('computeSpend throws with contractErrors on a malformed payload (no partial apply)', function () {
  var p = wrap([baseLine({ line_id: 'A' }), baseLine({ line_id: 'A' })]);
  assert.throws(function () { SpendEngine.computeSpend(p, {}); }, function (err) {
    return Array.isArray(err.contractErrors) && err.contractErrors.length > 0;
  });
});

// ---------------- tier assignment (Phase2 §2, worked examples §5) ----------------

test('assignTier: T3 by source_category (Example 3, CILT(UK))', function () {
  var line = baseLine({ source_category: 'Industry association', allocations: [] });
  var t = SpendEngine.assignTier(line, {});
  assert.equal(t.tier, 'T3');
});

test('assignTier: T1 when allocation matches Dynamics campaignVolumes verbatim', function () {
  var line = baseLine();
  var cv = {};
  cv[line.allocations[0].campaign_code] = { mql: 5, sql: 2, pipeline: 1000, won: 0 };
  var t = SpendEngine.assignTier(line, cv);
  assert.equal(t.tier, 'T1');
});

test('assignTier: T2 valid code, no Dynamics match yet (Example 2, TILOG-LOGISTIX before leads land)', function () {
  var line = baseLine({ allocations: [{ campaign_code: 'MKT-APAC-CAM-EV-2608-TILOG-LOGISTIX-C131', weight_pct: 100 }] });
  var t = SpendEngine.assignTier(line, {});
  assert.equal(t.tier, 'T2');
});

test('assignTier: T2 (weakest) for a Rule-1 failure with no allocations (Example 1, Google Ads Jan)', function () {
  var line = baseLine({ allocations: [], linter_status: 'Fix me' });
  var t = SpendEngine.assignTier(line, {});
  assert.equal(t.tier, 'T2');
  assert.match(t.reason, /Rule 1 failure/);
});

test('assignTier: manual_tier T3 override is honored even outside the source_category list', function () {
  var line = baseLine({ source_category: 'Advertising', manual_tier: 'T3' });
  var t = SpendEngine.assignTier(line, {});
  assert.equal(t.tier, 'T3');
});

// ---------------- category+supplier bucket map (Phase2 §3) ----------------

test('resolveBucket: supplier rules take precedence over category', function () {
  var cases = [
    ['Google Ireland Limited', 'Paid Media', 'Paid Search'],
    ["LinkedIn Ireland Unlimited Company", 'Paid Media', 'Paid Social'],
    ['Tuned Social', 'Agency', 'Paid Social'],
    ["Let's Click", 'Agency', 'Paid Search'],
    ['WEPA', 'Agency', 'PR & Media'],
    ['Hotwire Australia', 'Agency', 'PR & Media'],
    ['The Insight Collective', 'Agency', 'Email/Direct'],
    ['Reed Expo', 'Events', 'Events & Webinars'],
    ['Harry The Hirer', 'Events', 'Events & Webinars']
  ];
  cases.forEach(function (c) {
    var line = baseLine({ supplier: c[0], category: c[1] });
    var b = SpendEngine.resolveBucket(line, 'T2', {});
    assert.equal(b.bucket, c[2], c[0] + ' -> expected ' + c[2] + ' got ' + b.bucket);
    assert.equal(b.source, 'supplier-rule');
  });
});

test('resolveBucket: category fallback when no supplier rule fires', function () {
  var cases = [
    ['Paid Media', 'Unbucketed'],
    ['Events', 'Events & Webinars'],
    ['Agency', 'PR & Media'],
    ['Tooling', 'Unbucketed'],
    ['Other', 'Unbucketed']
  ];
  cases.forEach(function (c) {
    var line = baseLine({ supplier: 'NO SUPPLIER', category: c[0] });
    var b = SpendEngine.resolveBucket(line, 'T2', {});
    assert.equal(b.bucket, c[1], c[0]);
    assert.equal(b.source, 'category-fallback');
  });
});

test('resolveBucket: TBD / NO SUPPLIER / Multiple Suppliers fall through by design, never crash', function () {
  ['TBD', 'NO SUPPLIER', 'Multiple Suppliers'].forEach(function (s) {
    var line = baseLine({ supplier: s, category: 'Paid Media' });
    var b = SpendEngine.resolveBucket(line, 'T2', {});
    assert.equal(b.bucket, 'Unbucketed');
  });
});

test('resolveBucket: Production inherits the T1 campaign bucket via real Lead Source data', function () {
  var line = baseLine({ category: 'Production', supplier: 'Some Freelancer' });
  var code = line.allocations[0].campaign_code;
  var cv = {};
  cv[code] = { mql: 10, sql: 3, pipeline: 0, won: 0, leadSourceCounts: { 'Paid Social': 7, 'Organic': 2 } };
  var b = SpendEngine.resolveBucket(line, 'T1', cv);
  assert.equal(b.bucket, 'Paid Social');
  assert.equal(b.source, 'production-inherit');
});

test('resolveBucket: Production with no inheritable T1 bucket falls to Unbucketed, never guesses', function () {
  var line = baseLine({ category: 'Production', supplier: 'Some Freelancer', allocations: [] });
  var b = SpendEngine.resolveBucket(line, 'T2', {});
  assert.equal(b.bucket, 'Unbucketed');
});

// ---------------- exclusion rules ----------------

test('computeSpend: Declined/Cancelled lines are excluded from all aggregates but counted in recon', function () {
  var lines = [
    baseLine({ line_id: 'D1', approval: 'Declined', planned_eur: 500, actual_eur: 0 }),
    baseLine({ line_id: 'C1', approval: 'Cancelled', planned_eur: 300, actual_eur: 0 }),
    baseLine({ line_id: 'OK1' })
  ];
  var out = SpendEngine.computeSpend(wrap(lines), {});
  assert.equal(out.recon.excludedApproval.count, 2);
  assert.equal(out.recon.excludedApproval.plannedEur, 800);
  assert.equal(out.recon.totalSpend.plannedEur, 1000); // only OK1
  assert.equal(Object.keys(out.byCampaign).length, 1);
});

test('computeSpend: currency_verified false lines are excluded from EUR aggregates, tracked nominally', function () {
  var lines = [
    baseLine({ line_id: 'UKX', primary_region: 'UK', currency_verified: false, planned_eur: 1000, actual_eur: 900 }),
    baseLine({ line_id: 'FROK' })
  ];
  var out = SpendEngine.computeSpend(wrap(lines), {});
  assert.equal(out.recon.currencyUnverified.count, 1);
  assert.equal(out.recon.currencyUnverified.nominalActualEur, 900);
  assert.equal(out.recon.totalSpend.actualEur, 900); // only FROK's 900
  assert.equal(Object.keys(out.byCampaign).length, 1);
});

test('computeSpend: Fix-me lines (no allocations) stay in total-spend/recon, never in campaign/channel math', function () {
  var lines = [baseLine({ line_id: 'FIXME', allocations: [], linter_status: 'Fix me' })];
  var out = SpendEngine.computeSpend(wrap(lines), {});
  assert.equal(out.recon.fixMe.count, 1);
  assert.equal(out.recon.fixMe.actualEur, 900);
  assert.equal(out.recon.totalSpend.actualEur, 900);
  assert.equal(Object.keys(out.byCampaign).length, 0);
  assert.equal(Object.keys(out.byChannel).length, 0);
});

test('computeSpend: T3 lines stay in total-spend, excluded from channel/campaign math', function () {
  var lines = [baseLine({ line_id: 'T3L', source_category: 'Network' })];
  var out = SpendEngine.computeSpend(wrap(lines), {});
  assert.equal(out.recon.totalSpend.actualEur, 900);
  assert.equal(Object.keys(out.byCampaign).length, 0);
});

test('computeSpend: multi-campaign allocation splits cost by weight_pct, no double counting', function () {
  var line = baseLine({
    line_id: 'SPLIT', planned_eur: 1000, actual_eur: 1000,
    allocations: [
      { campaign_code: 'MKT-FR-CAM-DG-2604-Q2-C097', weight_pct: 60 },
      { campaign_code: 'MKT-DACH-CAM-DG-2604-Q2-C098', weight_pct: 40 }
    ]
  });
  var out = SpendEngine.computeSpend(wrap([line]), {});
  assert.equal(out.byCampaign['MKT-FR-CAM-DG-2604-Q2-C097'].actualEur, 600);
  assert.equal(out.byCampaign['MKT-DACH-CAM-DG-2604-Q2-C098'].actualEur, 400);
  assert.equal(out.byRegion.FR.actualEur, 600);
  assert.equal(out.byRegion.DACH.actualEur, 400);
});

test('computeSpend: baseline coverage caveat reports boards seen vs the full 11', function () {
  var out = SpendEngine.computeSpend(wrap([baseLine({ primary_region: 'FR' })]), {});
  assert.equal(out.recon.baselineCoverage.present.length, 1);
  assert.equal(out.recon.baselineCoverage.text, '1 of 11 region boards');
  assert.ok(out.recon.baselineCoverage.missing.indexOf('CM') >= 0);
});

// ---------------- spend_ingest header mapping ----------------

test('spend_ingest: maps migration-workbook-shaped rows into contract CostLines', function () {
  var rows = [
    ['Primary Region', 'Quarter', 'Description', 'Category', 'Source Category', 'Supplier', 'Planned (EUR)', 'Actual (EUR)', 'Invoice Ref', 'Entered By', 'Approval', 'Spend Status', 'Currency Flag', 'Campaign Code (raw)', 'Needs Reassign', 'Needs Monthly Review', 'Linter Status', 'Linter Detail'],
    ['NORDICS', '2026-Q3', 'Test event', 'Events', 'Events & Tradeshows', 'Elmia', 5000, 4800, '99001', 'a@b.com', 'Approved', 'Invoiced', 'UNVERIFIED', null, false, false, 'Fix me', 'no campaign code present']
  ];
  var res = SpendIngest.parseWorkbookRows(rows, { idPrefix: 'ING' });
  assert.equal(res.lines.length, 1);
  var l = res.lines[0];
  assert.equal(l.primary_region, 'Nordics');
  assert.equal(l.currency_verified, false);
  assert.equal(l.allocations.length, 0);
  var payload = SpendIngest.wrapContract(res.lines, 'monday-export');
  var v = SpendEngine.validatePayload(payload);
  assert.equal(v.valid, true);
});

test('spend_ingest: parseJsonPayload accepts a bare array or a full contract payload', function () {
  var r1 = SpendIngest.parseJsonPayload(JSON.stringify([baseLine()]));
  assert.equal(r1.payload.cost_lines.length, 1);
  var r2 = SpendIngest.parseJsonPayload(JSON.stringify(wrap([baseLine()])));
  assert.equal(r2.payload.cost_lines.length, 1);
  var r3 = SpendIngest.parseJsonPayload('not json');
  assert.ok(r3.error);
});

// ---------------- regression: real migration workbook ----------------

test('spend_data.js fixture is a valid contract payload with 300 lines', function () {
  var v = SpendEngine.validatePayload(BAKED_SPEND_PAYLOAD);
  assert.equal(v.valid, true, JSON.stringify(v.errors));
  assert.equal(BAKED_SPEND_PAYLOAD.cost_lines.length, 300);
});

test('computeSpend on the baked migration fixture: internal consistency, nothing silently vanishes', function () {
  var out = SpendEngine.computeSpend(BAKED_SPEND_PAYLOAD, {});
  var raw = BAKED_SPEND_PAYLOAD.cost_lines;

  var rawActualSum = raw.reduce(function (s, l) { return s + (l.actual_eur || 0); }, 0);
  var accountedFor = out.recon.totalSpend.actualEur + out.recon.excludedApproval.actualEur + out.recon.currencyUnverified.nominalActualEur;
  assert.ok(Math.abs(rawActualSum - accountedFor) < 0.01,
    'raw=' + rawActualSum + ' accounted=' + accountedFor);

  // Phase2 §4: 34 lines / €51,280 planned excluded via Declined+Cancelled approval.
  assert.equal(out.recon.excludedApproval.count, 34);
  assert.ok(Math.abs(out.recon.excludedApproval.plannedEur - 51280) < 1);

  // Phase2 §4: 7-board baseline coverage caveat (FR/APAC/Nordics/DACH/ES/IT/UK).
  assert.equal(out.recon.baselineCoverage.text, '7 of 11 region boards');

  // Phase2 §4 / migration Summary sheet: 292 of 300 lines have no campaign code.
  // recon.fixMe only tracks lines that reach fixMe processing (i.e. excludes
  // Declined/Cancelled lines, which return early into recon.excludedApproval
  // instead) — so the expected count here is 292 minus however many of those
  // 34 excluded lines were themselves also Fix-me.
  var expectedFixMe = raw.filter(function (l) {
    return l.linter_status === 'Fix me' && ['Declined', 'Cancelled'].indexOf(l.approval) < 0;
  }).length;
  assert.equal(out.recon.fixMe.count, expectedFixMe);

  // Phase2 §2 baseline: 2 of 300 lines are T1-eligible-by-code (still T2 here,
  // since no Dynamics campaignVolumes were supplied in this fixture-only run).
  var validCoded = raw.filter(function (l) { return (l.allocations || []).length > 0; });
  assert.equal(validCoded.length, 2);
});

test('computeSpend on the baked fixture: currency-unverified nominal holdout matches Phase2 §4', function () {
  var out = SpendEngine.computeSpend(BAKED_SPEND_PAYLOAD, {});
  // Phase2 §4 measured impact: Q1 €31,094 / Q2 €22,396 nominal actuals held out
  // (UK/Nordics/APAC). Our currencyUnverified bucket is all-quarters; check the
  // per-quarter split via the raw fixture directly for the two acceptance quarters.
  function nominalActualFor(quarter) {
    return BAKED_SPEND_PAYLOAD.cost_lines
      .filter(function (l) { return l.quarter === quarter && l.currency_verified === false && ['Declined', 'Cancelled'].indexOf(l.approval) < 0; })
      .reduce(function (s, l) { return s + (l.actual_eur || 0); }, 0);
  }
  assert.ok(Math.abs(nominalActualFor('2026-Q1') - 31094) < 1);
  assert.ok(Math.abs(nominalActualFor('2026-Q2') - 22396) < 1);
  assert.ok(out.recon.currencyUnverified.count > 0);
});

test('computeSpend on the baked fixture: EUR-verified-region actuals match Phase2 §4 table (all approval states)', function () {
  var out = SpendEngine.computeSpend(BAKED_SPEND_PAYLOAD, {});
  // Phase2 §4 table is "actuals, all approval states, nominal" — i.e. it does
  // NOT apply the contract's Declined/Cancelled exclusion. Our engine's
  // byQuarter DOES apply that exclusion (contract §1, LOCKED). Reproduce the
  // addendum's own slice directly from the fixture to confirm the two numbers
  // differ by exactly the excluded-approval actuals for that quarter — i.e.
  // fully reconciled, not silently divergent.
  function allApprovalStatesActual(quarter) {
    return BAKED_SPEND_PAYLOAD.cost_lines
      .filter(function (l) { return l.quarter === quarter && l.currency_verified !== false; })
      .reduce(function (s, l) { return s + (l.actual_eur || 0); }, 0);
  }
  function excludedApprovalActual(quarter) {
    return BAKED_SPEND_PAYLOAD.cost_lines
      .filter(function (l) { return l.quarter === quarter && l.currency_verified !== false && ['Declined', 'Cancelled'].indexOf(l.approval) >= 0; })
      .reduce(function (s, l) { return s + (l.actual_eur || 0); }, 0);
  }
  ['2026-Q1', '2026-Q2'].forEach(function (q) {
    var engineActual = out.byQuarter[q] ? out.byQuarter[q].actualEur : 0;
    assert.ok(Math.abs((allApprovalStatesActual(q) - excludedApprovalActual(q)) - engineActual) < 0.01, q);
  });
  assert.ok(Math.abs(allApprovalStatesActual('2026-Q1') - 88594) < 1);
  assert.ok(Math.abs(allApprovalStatesActual('2026-Q2') - 53761) < 1);
});
