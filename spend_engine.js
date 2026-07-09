// ============================================================
// PTV MARKETING SPEND ATTRIBUTION — spend_engine
// Pure-function module. No DOM. Runs identically in Node (tests)
// and in the browser (Spend & ROI tab).
//
// Consumes the Phase 2 Data-Contract Addendum v1.0 JSON payload
// (monday -> spend_engine) plus the existing dashboard's computed
// state (campaignVolumes: mql/sql/pipeline/won per Dynamics Source
// Campaign, extended here with leadSourceCounts/pipelineOpps/wonOpps
// so this engine never has to fabricate a per-campaign channel).
//
// Spec authority: spend-attribution-spec.md v1.0 (§3-§5, §7),
// Phase2-Data-Contract-Addendum.md v1.0.
// ============================================================

(function (root, factory) {
  var mod = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = mod;
  if (root) root.SpendEngine = mod;
})(typeof window !== 'undefined' ? window : (typeof globalThis !== 'undefined' ? globalThis : null), function () {
  'use strict';

  var CONTRACT_VERSION = '1.0';

  // All 11 region boards named in the spec's monday group list (Phase1 §2).
  // Baseline-coverage caveat (Phase2 §4) measures ingested boards against this.
  var ALL_REGION_BOARDS = ['FR', 'DACH', 'BNL', 'IT', 'ES', 'UK', 'Nordics', 'EE', 'APAC', 'US', 'CM'];

  var CATEGORY_LIST = ['Paid Media', 'Agency', 'Events', 'Tooling', 'Production', 'Other'];
  var APPROVAL_LIST = ['Approved', 'In review', 'Requested', 'Declined', 'Cancelled'];
  var EXCLUDED_APPROVALS = ['Declined', 'Cancelled']; // excluded from ALL aggregates, counted in recon only
  var SPEND_STATUS_LIST = ['Planned', 'Committed', 'Invoiced'];

  // Tier rule 1 (Phase2 §2): source_category membership -> T3, tracked but
  // excluded from CAC/ROAS/channel math.
  var T3_SOURCE_CATEGORIES = ['Federations', 'Industry association', 'Network', 'Customer Success'];

  var CHANNEL_BUCKETS = ['Events & Webinars', 'Paid Search', 'Paid Social', 'PR & Media', 'Email/Direct', 'Unbucketed'];

  // Real Lead Source values (Dynamics closed list, per the dashboard's own
  // marketing-sourced definition) mapped onto the H1 tier-2 bucket set.
  // Organic / Referrals / AI Referrals have no paid-channel bucket to inherit
  // into and fall to Unbucketed by design (not a guess).
  var LEAD_SOURCE_TO_BUCKET = {
    'Paid Search': 'Paid Search',
    'Paid Social': 'Paid Social',
    'Email': 'Email/Direct',
    'Direct': 'Email/Direct',
    'PR & Media': 'PR & Media',
    'Events & Webinars': 'Events & Webinars'
  };

  // 3a. Supplier rules (Phase2 §3a) — ordered, first match wins. Matched as a
  // substring against the supplier string normalized to UPPER/trim/collapsed
  // whitespace. Patterns are already the normalized form.
  var SUPPLIER_RULES = [
    { pattern: 'GOOGLE', bucket: 'Paid Search' },
    { pattern: 'LINKEDIN', bucket: 'Paid Social' },
    { pattern: 'TUNED SOCIAL', bucket: 'Paid Social' },
    { pattern: "LET'S CLICK", bucket: 'Paid Search' },
    { pattern: 'WEPA', bucket: 'PR & Media' },
    { pattern: 'HUSS', bucket: 'PR & Media' },
    { pattern: 'DVV', bucket: 'PR & Media' },
    { pattern: 'HOTWIRE', bucket: 'PR & Media' },
    { pattern: "M/S KARLOF", bucket: 'PR & Media' }, // matched after diacritic-stripping normalization
    { pattern: 'TECVIA', bucket: 'PR & Media' },
    { pattern: 'VERKEHRSRUNDSCHAU', bucket: 'PR & Media' },
    { pattern: 'ZUBINEWS', bucket: 'PR & Media' },
    { pattern: 'LOGISTICAMENTE', bucket: 'PR & Media' },
    { pattern: 'KOSTER PUBLISHING', bucket: 'PR & Media' },
    { pattern: 'MLC', bucket: 'PR & Media' },
    { pattern: 'MCL CONSULTING', bucket: 'PR & Media' },
    { pattern: 'FRAUNHOFER', bucket: 'PR & Media' },
    { pattern: 'THE INSIGHT COLLECTIVE', bucket: 'Email/Direct' },
    { pattern: 'REED EXPO', bucket: 'Events & Webinars' },
    { pattern: 'SVENSKA MASSAN', bucket: 'Events & Webinars' },
    { pattern: 'ELMIA', bucket: 'Events & Webinars' },
    { pattern: 'NOVA SPECTRUM', bucket: 'Events & Webinars' },
    { pattern: 'FIRA', bucket: 'Events & Webinars' },
    { pattern: 'FIERA MILANO', bucket: 'Events & Webinars' },
    { pattern: 'COMEXPOSIUM', bucket: 'Events & Webinars' },
    { pattern: 'EASYFAIRS', bucket: 'Events & Webinars' },
    { pattern: 'CLOSERSTILL', bucket: 'Events & Webinars' },
    { pattern: 'CLARION', bucket: 'Events & Webinars' },
    { pattern: 'MARKETFORCE', bucket: 'Events & Webinars' },
    { pattern: 'AKOLADE', bucket: 'Events & Webinars' },
    { pattern: 'STEMADA', bucket: 'Events & Webinars' },
    { pattern: 'NSSC', bucket: 'Events & Webinars' },
    { pattern: 'RICHMOND ITALIA', bucket: 'Events & Webinars' },
    { pattern: 'TRANSLOGICA', bucket: 'Events & Webinars' },
    { pattern: 'BVL', bucket: 'Events & Webinars' },
    { pattern: 'BAGHERA', bucket: 'Events & Webinars' },
    { pattern: 'VISPARIS', bucket: 'Events & Webinars' },
    { pattern: 'CADET_LINAS', bucket: 'Events & Webinars' },
    { pattern: 'CADET LINAS', bucket: 'Events & Webinars' },
    { pattern: 'CLEVERDIS', bucket: 'Events & Webinars' },
    { pattern: 'MILLENIUM', bucket: 'Events & Webinars' },
    { pattern: 'HARRY THE HIRER', bucket: 'Events & Webinars' },
    { pattern: 'PIXARTPRINTING', bucket: 'Events & Webinars' },
    { pattern: 'NH HOTELS', bucket: 'Events & Webinars' },
    { pattern: 'DOLCE', bucket: 'Events & Webinars' },
    { pattern: 'TORET', bucket: 'Events & Webinars' },
    { pattern: 'FEDIS HORECA', bucket: 'Events & Webinars' },
    { pattern: 'VIKING', bucket: 'Events & Webinars' },
    { pattern: 'PRIME CREATIVE', bucket: 'Events & Webinars' },
    { pattern: 'INADRA', bucket: 'Events & Webinars' },
    { pattern: 'COLOUR CUBE', bucket: 'Events & Webinars' },
    { pattern: 'UK VIDEOMASTERY', bucket: 'Events & Webinars' },
    { pattern: 'LAKE FIVE', bucket: 'Events & Webinars' },
    { pattern: 'CADIS', bucket: 'Events & Webinars' }
  ];

  // 3b. Category fallback (Phase2 §3b), used only when no supplier rule fires.
  // Production is special-cased in resolveBucket (inherits from its campaign).
  var CATEGORY_FALLBACK = {
    'Paid Media': { bucket: 'Unbucketed', note: 'paid media, platform unknown — the Search vs Social split is the whole point of the channel grain' },
    'Events': { bucket: 'Events & Webinars', note: '' },
    'Agency': { bucket: 'PR & Media', note: 'PR retainers dominate this category in real migrated data' },
    'Tooling': { bucket: 'Unbucketed', note: 'usually T3-adjacent anyway' },
    'Other': { bucket: 'Unbucketed', note: '' }
  };

  function normalize(s) {
    return String(s == null ? '' : s)
      .toUpperCase()
      .normalize('NFD').replace(/[̀-ͯ]/g, '') // strip diacritics (Ö, é, etc.)
      .replace(/\s+/g, ' ')
      .trim();
  }

  function round2(n) { return Math.round(n * 100) / 100; }

  // ------------------------------------------------------------
  // Contract validation (§1 "Engine input invariants")
  // Reject the whole payload if violated — no partial apply, same
  // philosophy as the dashboard's recon-before-apply.
  // ------------------------------------------------------------
  function validatePayload(payload) {
    var errors = [];
    if (!payload || typeof payload !== 'object') {
      return { valid: false, errors: ['payload is not an object'] };
    }
    if (payload.contract_version !== CONTRACT_VERSION) {
      errors.push('unknown contract_version: ' + payload.contract_version);
    }
    if (!Array.isArray(payload.cost_lines)) {
      errors.push('cost_lines is not an array');
      return { valid: false, errors: errors };
    }
    var seen = {};
    payload.cost_lines.forEach(function (line, i) {
      var id = line && line.line_id;
      if (id === undefined || id === null || id === '') {
        errors.push('line[' + i + ']: missing line_id');
      } else {
        if (seen[id]) errors.push('duplicate line_id: ' + id);
        seen[id] = true;
      }
      var label = id || ('line[' + i + ']');
      if (line.category != null && CATEGORY_LIST.indexOf(line.category) < 0) {
        errors.push(label + ': invalid category "' + line.category + '"');
      }
      if (line.approval != null && APPROVAL_LIST.indexOf(line.approval) < 0) {
        errors.push(label + ': invalid approval "' + line.approval + '"');
      }
      if (line.spend_status != null && SPEND_STATUS_LIST.indexOf(line.spend_status) < 0) {
        errors.push(label + ': invalid spend_status "' + line.spend_status + '"');
      }
      var allocs = line.allocations || [];
      if (allocs.length) {
        var sum = allocs.reduce(function (s, a) { return s + (Number(a.weight_pct) || 0); }, 0);
        if (Math.abs(sum - 100) > 0.01) {
          errors.push(label + ': allocation weights sum to ' + sum + ', not 100');
        }
      }
    });
    return { valid: errors.length === 0, errors: errors };
  }

  // ------------------------------------------------------------
  // Tier assignment (Phase2 §2, LOCKED) — recomputed every ingestion run.
  // `line.manual_tier` is NOT part of the v1.0 contract; it's an additive,
  // backward-compatible hook for the "manually set T3, preserved across runs"
  // clause the contract mentions without naming a field. Absent = ignored.
  // ------------------------------------------------------------
  function assignTier(line, campaignVolumes) {
    if (T3_SOURCE_CATEGORIES.indexOf(line.source_category) >= 0) {
      return { tier: 'T3', reason: 'source_category is overhead-adjacent (memberships/relationship spend)' };
    }
    if (line.manual_tier === 'T3') {
      return { tier: 'T3', reason: 'manual override (marketer/Dan)' };
    }
    var allocations = line.allocations || [];
    var verbatimMatch = campaignVolumes && allocations.some(function (a) {
      return Object.prototype.hasOwnProperty.call(campaignVolumes, a.campaign_code);
    });
    if (verbatimMatch) {
      return { tier: 'T1', reason: 'campaign code matches a Dynamics Source Campaign verbatim' };
    }
    if (!allocations.length) {
      return { tier: 'T2', reason: 'no/invalid campaign code (Rule 1 failure) — weakest T2, bucket via category+supplier map only' };
    }
    return { tier: 'T2', reason: 'valid code, no Dynamics match yet' };
  }

  function parseAllocationRegion(campaignCode) {
    if (!campaignCode) return null;
    var parts = String(campaignCode).split('-');
    return parts.length > 1 ? parts[1] : null;
  }

  function dominantChannelBucket(leadSourceCounts) {
    if (!leadSourceCounts) return null;
    var best = null, bestN = 0;
    Object.keys(leadSourceCounts).forEach(function (ls) {
      var bucket = LEAD_SOURCE_TO_BUCKET[ls];
      if (!bucket) return;
      if (leadSourceCounts[ls] > bestN) { bestN = leadSourceCounts[ls]; best = bucket; }
    });
    return best;
  }

  // ------------------------------------------------------------
  // Category + supplier -> Lead-Source bucket (Phase2 §3).
  // Resolution order: supplier rule first, then category fallback, else
  // Unbucketed. Never guesses — Unbucketed is an honest bucket, not a default
  // that gets silently absorbed elsewhere.
  // ------------------------------------------------------------
  function resolveBucket(line, tier, campaignVolumes) {
    var normSupplier = normalize(line.supplier);
    for (var i = 0; i < SUPPLIER_RULES.length; i++) {
      if (normSupplier.indexOf(SUPPLIER_RULES[i].pattern) >= 0) {
        return { bucket: SUPPLIER_RULES[i].bucket, source: 'supplier-rule', note: 'supplier pattern "' + SUPPLIER_RULES[i].pattern + '"' };
      }
    }
    if (line.category === 'Production') {
      if (tier === 'T1' && (line.allocations || []).length) {
        var code = line.allocations[0].campaign_code;
        var cv = campaignVolumes && campaignVolumes[code];
        var inherited = cv && dominantChannelBucket(cv.leadSourceCounts);
        if (inherited) {
          return { bucket: inherited, source: 'production-inherit', note: 'inherited from campaign ' + code };
        }
      }
      return { bucket: 'Unbucketed', source: 'category-fallback', note: 'Production, no T1 campaign bucket available to inherit' };
    }
    var fb = line.category != null ? CATEGORY_FALLBACK[line.category] : null;
    if (fb) return { bucket: fb.bucket, source: 'category-fallback', note: fb.note };
    return { bucket: 'Unbucketed', source: 'no-category', note: 'category missing or unmapped' };
  }

  function newAgg() {
    return { plannedEur: 0, actualEur: 0, count: 0, tierComposition: { T1: 0, T2: 0, T3: 0 } };
  }
  function addToAgg(agg, line, plannedShare, actualShare) {
    agg.plannedEur += plannedShare || 0;
    agg.actualEur += actualShare || 0;
    agg.count += 1;
    agg.tierComposition[line._tier] = (agg.tierComposition[line._tier] || 0) + 1;
  }
  function finalizeTierComposition(tc) {
    var total = (tc.T1 || 0) + (tc.T2 || 0) + (tc.T3 || 0);
    var out = { T1: tc.T1 || 0, T2: tc.T2 || 0, T3: tc.T3 || 0, total: total };
    ['T1', 'T2', 'T3'].forEach(function (t) {
      out[t + 'Pct'] = total > 0 ? round2(out[t] / total * 100) : 0;
    });
    return out;
  }

  // ------------------------------------------------------------
  // Main entry point.
  // existingState: { campaignVolumes: { [dynamicsSourceCampaign]: {mql,sql,
  //   pipeline,won,pipelineOpps,wonOpps,leadSourceCounts} }, periodResults:
  //   optional { q1:{mql,sql,pipelineACV,wonACV}, q2:{...} } for the period view }
  // ------------------------------------------------------------
  function computeSpend(payload, existingState) {
    var validation = validatePayload(payload);
    if (!validation.valid) {
      var err = new Error('spend payload failed contract invariants — rejected whole payload, no partial apply');
      err.contractErrors = validation.errors;
      throw err;
    }
    existingState = existingState || {};
    var campaignVolumes = existingState.campaignVolumes || {};
    var periodResults = existingState.periodResults || {};

    var boardsSeen = {};
    var recon = {
      excludedApproval: { count: 0, plannedEur: 0, actualEur: 0, byApproval: {} },
      approvalUnresolved: 0,
      currencyUnverified: { count: 0, nominalPlannedEur: 0, nominalActualEur: 0, byRegion: {} },
      fixMe: { count: 0, plannedEur: 0, actualEur: 0, lineIds: [] },
      unbucketed: { count: 0, actualEur: 0, byQuarter: {} },
      spendStatusDerived: { count: 0, actualEur: 0 },
      needsMonthlyReview: { count: 0 },
      needsReassign: { count: 0 },
      totalSpend: { plannedEur: 0, actualEur: 0, tierComposition: { T1: 0, T2: 0, T3: 0 } }
    };

    var byCampaign = {};
    var byChannel = {};
    var byRegion = {};
    var byQuarter = {};
    var lines = [];

    payload.cost_lines.forEach(function (raw) {
      var line = Object.assign({}, raw);
      if (line.primary_region) boardsSeen[line.primary_region] = true;

      if (EXCLUDED_APPROVALS.indexOf(line.approval) >= 0) {
        recon.excludedApproval.count++;
        recon.excludedApproval.plannedEur += line.planned_eur || 0;
        recon.excludedApproval.actualEur += line.actual_eur || 0;
        recon.excludedApproval.byApproval[line.approval] = (recon.excludedApproval.byApproval[line.approval] || 0) + 1;
        lines.push(Object.assign(line, { _excluded: 'approval' }));
        return;
      }
      if (line.approval == null) recon.approvalUnresolved++;

      var tierInfo = assignTier(line, campaignVolumes);
      line._tier = tierInfo.tier;
      line._tierReason = tierInfo.reason;
      var bucketInfo = resolveBucket(line, tierInfo.tier, campaignVolumes);
      line._bucket = bucketInfo.bucket;
      line._bucketSource = bucketInfo.source;

      if (line.needs_monthly_review) recon.needsMonthlyReview.count++;
      if (line.needs_reassign) recon.needsReassign.count++;
      if (line.spend_status_derived) {
        recon.spendStatusDerived.count++;
        recon.spendStatusDerived.actualEur += line.actual_eur || 0;
      }

      var isFixMe = !(line.allocations || []).length;
      if (isFixMe) {
        recon.fixMe.count++;
        recon.fixMe.plannedEur += line.planned_eur || 0;
        recon.fixMe.actualEur += line.actual_eur || 0;
        recon.fixMe.lineIds.push(line.line_id);
      }
      if (bucketInfo.bucket === 'Unbucketed' && (line.allocations || []).length) {
        // only "real" unbucketed lines (valid code, still no channel) — Fix-me
        // lines are already tracked in recon.fixMe and don't enter channel math.
        recon.unbucketed.count++;
        recon.unbucketed.actualEur += line.actual_eur || 0;
        var uq = line.quarter || '(no quarter)';
        recon.unbucketed.byQuarter[uq] = (recon.unbucketed.byQuarter[uq] || 0) + (line.actual_eur || 0);
      }

      var currencyOk = line.currency_verified !== false;
      if (!currencyOk) {
        recon.currencyUnverified.count++;
        recon.currencyUnverified.nominalPlannedEur += line.planned_eur || 0;
        recon.currencyUnverified.nominalActualEur += line.actual_eur || 0;
        var r = line.primary_region || '(unknown)';
        recon.currencyUnverified.byRegion[r] = recon.currencyUnverified.byRegion[r] || { plannedEur: 0, actualEur: 0, count: 0 };
        recon.currencyUnverified.byRegion[r].count++;
        recon.currencyUnverified.byRegion[r].plannedEur += line.planned_eur || 0;
        recon.currencyUnverified.byRegion[r].actualEur += line.actual_eur || 0;
      }

      lines.push(line);

      // Total-spend picture: every included, currency-verified line, no
      // matter tier or Fix-me status (T3 and Fix-me stay in the total picture
      // per spec; only Declined/Cancelled and currency-unverified are held out).
      if (currencyOk) {
        recon.totalSpend.plannedEur += line.planned_eur || 0;
        recon.totalSpend.actualEur += line.actual_eur || 0;
        recon.totalSpend.tierComposition[line._tier] = (recon.totalSpend.tierComposition[line._tier] || 0) + 1;

        // Period view (quarter grain) — spend-only; results joined from the
        // caller's periodResults if supplied. Includes Fix-me (this is not
        // campaign/channel/CAC math, just spend-by-quarter for budget pacing).
        var q = line.quarter || '(no quarter)';
        if (!byQuarter[q]) byQuarter[q] = newAgg();
        addToAgg(byQuarter[q], line, line.planned_eur, line.actual_eur);
      }

      // Campaign/channel/region math: excluded entirely for Fix-me lines and
      // T3 lines (T3 tracked in total-spend only, per spec §5) and currency-
      // unverified lines, per contract.
      if (currencyOk && !isFixMe && line._tier !== 'T3') {
        if (!byChannel[line._bucket]) byChannel[line._bucket] = newAgg();
        addToAgg(byChannel[line._bucket], line, line.planned_eur, line.actual_eur);

        (line.allocations || []).forEach(function (a) {
          var share = (Number(a.weight_pct) || 0) / 100;
          var plannedShare = (line.planned_eur || 0) * share;
          var actualShare = (line.actual_eur || 0) * share;

          if (!byCampaign[a.campaign_code]) {
            byCampaign[a.campaign_code] = { plannedEur: 0, actualEur: 0, count: 0, tierComposition: { T1: 0, T2: 0, T3: 0 } };
          }
          var cAgg = byCampaign[a.campaign_code];
          cAgg.plannedEur += plannedShare; cAgg.actualEur += actualShare; cAgg.count += 1;
          cAgg.tierComposition[line._tier] = (cAgg.tierComposition[line._tier] || 0) + 1;

          var region = parseAllocationRegion(a.campaign_code) || '(unresolved)';
          if (!byRegion[region]) byRegion[region] = newAgg();
          byRegion[region].plannedEur += plannedShare;
          byRegion[region].actualEur += actualShare;
          byRegion[region].count += 1;
          byRegion[region].tierComposition[line._tier] = (byRegion[region].tierComposition[line._tier] || 0) + 1;
        });
      }
    });

    // Join results onto byCampaign from campaignVolumes (lifetime, cohort grain).
    Object.keys(byCampaign).forEach(function (code) {
      var c = byCampaign[code];
      var cv = campaignVolumes[code] || { mql: 0, sql: 0, pipeline: 0, won: 0, pipelineOpps: 0, wonOpps: 0 };
      c.mql = cv.mql || 0;
      c.sql = cv.sql || 0;
      c.pipelineAcv = round2(cv.pipeline || 0);
      c.wonAcv = round2(cv.won || 0);
      c.pipelineOpps = cv.pipelineOpps || 0;
      c.wonOpps = cv.wonOpps || 0;
      c.cpl = (c.actualEur > 0 && c.mql > 0) ? round2(c.actualEur / c.mql) : null;
      c.costPerSql = (c.actualEur > 0 && c.sql > 0) ? round2(c.actualEur / c.sql) : null;
      c.costPerOpp = (c.actualEur > 0 && c.pipelineOpps > 0) ? round2(c.actualEur / c.pipelineOpps) : null;
      c.cac = (c.actualEur > 0 && c.wonOpps > 0) ? { value: round2(c.actualEur / c.wonOpps), flagged: 'directional', reason: 'won-based CAC is structurally noisy at current deal volume' } : null;
      c.roas = (c.actualEur > 0) ? round2(c.pipelineAcv / c.actualEur * 100) / 100 : null;
      c.roi = (c.actualEur > 0) ? { value: round2((c.wonAcv - c.actualEur) / c.actualEur * 100), flagged: 'directional', reason: 'won-based ROI is permanently directional at current deal volume' } : null;
      c.variance = round2(c.actualEur - c.plannedEur);
      c.tierComposition = finalizeTierComposition(c.tierComposition);
    });
    Object.keys(byChannel).forEach(function (k) {
      byChannel[k].variance = round2(byChannel[k].actualEur - byChannel[k].plannedEur);
      byChannel[k].tierComposition = finalizeTierComposition(byChannel[k].tierComposition);
    });
    Object.keys(byRegion).forEach(function (k) {
      byRegion[k].variance = round2(byRegion[k].actualEur - byRegion[k].plannedEur);
      byRegion[k].tierComposition = finalizeTierComposition(byRegion[k].tierComposition);
    });
    Object.keys(byQuarter).forEach(function (k) {
      var qa = byQuarter[k];
      qa.variance = round2(qa.actualEur - qa.plannedEur);
      qa.tierComposition = finalizeTierComposition(qa.tierComposition);
      if (periodResults[k]) {
        qa.results = periodResults[k];
        qa.cpl = (qa.actualEur > 0 && periodResults[k].mql > 0) ? round2(qa.actualEur / periodResults[k].mql) : null;
        qa.costPerSql = (qa.actualEur > 0 && periodResults[k].sql > 0) ? round2(qa.actualEur / periodResults[k].sql) : null;
      }
    });

    recon.totalSpend.plannedEur = round2(recon.totalSpend.plannedEur);
    recon.totalSpend.actualEur = round2(recon.totalSpend.actualEur);
    recon.totalSpend.tierComposition = finalizeTierComposition(recon.totalSpend.tierComposition);
    recon.excludedApproval.plannedEur = round2(recon.excludedApproval.plannedEur);
    recon.excludedApproval.actualEur = round2(recon.excludedApproval.actualEur);
    recon.currencyUnverified.nominalPlannedEur = round2(recon.currencyUnverified.nominalPlannedEur);
    recon.currencyUnverified.nominalActualEur = round2(recon.currencyUnverified.nominalActualEur);
    recon.fixMe.plannedEur = round2(recon.fixMe.plannedEur);
    recon.fixMe.actualEur = round2(recon.fixMe.actualEur);

    // Region spend/results mismatch (architecture item 4) — derived purely
    // from data already at hand, no extra input required.
    var regionsWithSpend = Object.keys(byRegion);
    var regionsWithResultsSet = {};
    Object.keys(campaignVolumes).forEach(function (code) {
      var cv = campaignVolumes[code];
      if ((cv.mql || cv.sql || cv.pipeline || cv.won)) {
        var r = parseAllocationRegion(code);
        if (r) regionsWithResultsSet[r] = true;
      }
    });
    var regionsWithResults = Object.keys(regionsWithResultsSet);
    recon.regionSpendNoResults = regionsWithSpend.filter(function (r) { return regionsWithResultsSet[r] === undefined && r !== '(unresolved)'; });
    recon.regionResultsNoSpend = regionsWithResults.filter(function (r) { return byRegion[r] === undefined; });

    var boardsPresent = ALL_REGION_BOARDS.filter(function (b) { return boardsSeen[b]; });
    var boardsMissing = ALL_REGION_BOARDS.filter(function (b) { return !boardsSeen[b]; });
    recon.baselineCoverage = {
      present: boardsPresent, missing: boardsMissing,
      text: boardsPresent.length + ' of ' + ALL_REGION_BOARDS.length + ' region boards',
      caveat: boardsMissing.length ? ('Missing boards: ' + boardsMissing.join(', ') + ' — figures below are internally consistent, not a full-company H1 restatement (Phase2 §4).') : null
    };

    return {
      meta: {
        contract_version: payload.contract_version,
        extracted_at: payload.extracted_at,
        source: payload.source,
        lineCount: payload.cost_lines.length,
        computedAt: new Date().toISOString()
      },
      lines: lines,
      recon: recon,
      byCampaign: byCampaign,
      byChannel: byChannel,
      byRegion: byRegion,
      byQuarter: byQuarter
    };
  }

  return {
    CONTRACT_VERSION: CONTRACT_VERSION,
    ALL_REGION_BOARDS: ALL_REGION_BOARDS,
    CATEGORY_LIST: CATEGORY_LIST,
    APPROVAL_LIST: APPROVAL_LIST,
    SPEND_STATUS_LIST: SPEND_STATUS_LIST,
    T3_SOURCE_CATEGORIES: T3_SOURCE_CATEGORIES,
    CHANNEL_BUCKETS: CHANNEL_BUCKETS,
    SUPPLIER_RULES: SUPPLIER_RULES,
    CATEGORY_FALLBACK: CATEGORY_FALLBACK,
    normalize: normalize,
    validatePayload: validatePayload,
    assignTier: assignTier,
    resolveBucket: resolveBucket,
    parseAllocationRegion: parseAllocationRegion,
    dominantChannelBucket: dominantChannelBucket,
    computeSpend: computeSpend
  };
});
