import { isMeaningfulCorrectionReason } from './correction-feedback.mjs';

function wasArbitrated(record) {
  return record?.result?.dualEval?.result === 'arbitration'
    || Boolean(record?.result?.recognitionArbitration)
    || record?.originalResult?.dualEval?.result === 'arbitration'
    || Boolean(record?.originalResult?.recognitionArbitration);
}

function isCorrected(record) {
  return Boolean(
    record?.correctionReason
    || record?.corrected
    || (record?.originalResult && Number.isFinite(record?.result?.score) && record.originalResult.score !== record.result.score)
  );
}

/**
 * Compute task-level quality, arbitration, policy audit, and token cache metrics across records.
 */
export function summarizeTaskMetrics(records = []) {
  const list = Array.isArray(records) ? records : [];
  const byState = {};
  const presetMap = new Map();

  let scoredCount = 0;
  let scoreSum = 0;
  let submittedCount = 0;
  let pendingReviewCount = 0;
  let pausedCount = 0;
  let uncertainStateCount = 0;
  let blankCount = 0;
  let correctionCount = 0;
  let meaningfulCorrectionCount = 0;

  let dualEvalTotal = 0;
  let dualEvalArbitrated = 0;
  let recognitionUncertainCount = 0;
  let gradingIssueCount = 0;
  let policyIssueCount = 0;
  let consistencyIssueCount = 0;
  let formatWarningCount = 0;

  let trackedRecords = 0;
  let calls = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let totalTokens = 0;
  let cachedTokens = 0;
  let reasoningTokens = 0;

  let timingRecords = 0;
  let gradingTimingRecords = 0;
  let totalPaperDurationMs = 0;
  let totalGradingDurationMs = 0;
  const modelMap = new Map();

  for (const record of list) {
    const state = record?.state || 'unknown';
    byState[state] = (byState[state] || 0) + 1;
    if (state === 'submitted') submittedCount++;
    else if (state === 'review') pendingReviewCount++;
    else if (state === 'paused') pausedCount++;
    else if (state === 'uncertain') uncertainStateCount++;

    if (record?.blankDetection?.isBlank) blankCount++;

    const presetName = record?.presetName || '未命名方案';
    let presetEntry = presetMap.get(presetName);
    if (!presetEntry) {
      presetEntry = {
        presetName,
        total: 0,
        scoredCount: 0,
        _scoreSum: 0,
        _durationSum: 0,
        _durationCount: 0,
        correctionCount: 0,
        arbitratedCount: 0,
        totalTokens: 0,
        cachedTokens: 0
      };
      presetMap.set(presetName, presetEntry);
    }
    presetEntry.total++;

    const score = record?.result?.score;
    if (typeof score === 'number' && Number.isFinite(score)) {
      scoredCount++;
      scoreSum += score;
      presetEntry.scoredCount++;
      presetEntry._scoreSum += score;
    }

    if (isCorrected(record)) {
      correctionCount++;
      presetEntry.correctionCount++;
      if (isMeaningfulCorrectionReason(record?.correctionReason)) meaningfulCorrectionCount++;
    }

    const arbitrated = wasArbitrated(record);
    if (record?.result?.dualEval || record?.originalResult?.dualEval) {
      dualEvalTotal++;
    }
    if (arbitrated) {
      dualEvalArbitrated++;
      presetEntry.arbitratedCount++;
    }

    if (record?.result?.recognition?.status === 'uncertain' || Boolean(record?.result?.recognitionWarning)) {
      recognitionUncertainCount++;
    }
    if (Array.isArray(record?.result?.gradingIssues) && record.result.gradingIssues.length > 0) {
      gradingIssueCount++;
    }
    if (Array.isArray(record?.result?.policyAudit?.policyIssues) && record.result.policyAudit.policyIssues.length > 0) {
      policyIssueCount++;
    }
    if (Array.isArray(record?.result?.policyAudit?.consistencyIssues) && record.result.policyAudit.consistencyIssues.length > 0) {
      consistencyIssueCount++;
    }
    if (record?.result?.formatWarning) {
      formatWarningCount++;
    }

    const usage = record?.result?.totalUsage || record?.originalResult?.totalUsage;
    if (usage && typeof usage === 'object') {
      trackedRecords++;
      calls += Number(usage.calls) || 0;
      inputTokens += Number(usage.inputTokens) || 0;
      outputTokens += Number(usage.outputTokens) || 0;
      totalTokens += Number(usage.totalTokens) || 0;
      cachedTokens += Number(usage.cachedTokens) || 0;
      reasoningTokens += Number(usage.reasoningTokens) || 0;
      presetEntry.totalTokens += Number(usage.totalTokens) || 0;
      presetEntry.cachedTokens += Number(usage.cachedTokens) || 0;
    }

    const recTiming = record?.timing;
    const resTiming = record?.result?.timing || record?.originalResult?.timing;
    const paperMs = Number.isFinite(recTiming?.activeDurationMs)
      ? recTiming.activeDurationMs
      : Number.isFinite(recTiming?.totalDurationMs)
        ? recTiming.totalDurationMs
        : Number.isFinite(resTiming?.gradingDurationMs)
          ? resTiming.gradingDurationMs
          : null;
    const gradeMs = Number.isFinite(recTiming?.gradingMs)
      ? recTiming.gradingMs
      : Number.isFinite(resTiming?.gradingDurationMs)
        ? resTiming.gradingDurationMs
        : null;
    if (paperMs !== null && paperMs >= 0) {
      timingRecords++;
      totalPaperDurationMs += paperMs;
      presetEntry._durationSum += paperMs;
      presetEntry._durationCount++;
    }
    if (gradeMs !== null && gradeMs >= 0) {
      gradingTimingRecords++;
      totalGradingDurationMs += gradeMs;
    }
    const modelEntries = Array.isArray(recTiming?.models) && recTiming.models.length
      ? recTiming.models
      : Array.isArray(resTiming?.models)
        ? resTiming.models
        : [];
    for (const m of modelEntries) {
      if (!m || !m.model || !Number.isFinite(m.durationMs) || m.durationMs < 0) continue;
      const provider = m.provider || '';
      const key = provider ? `${provider} / ${m.model}` : m.model;
      let stat = modelMap.get(key);
      if (!stat) {
        stat = {
          key,
          provider,
          model: m.model,
          calls: 0,
          completedCount: 0,
          failedCount: 0,
          totalDurationMs: 0,
          _completedDurationSum: 0,
          minDurationMs: Infinity,
          maxDurationMs: 0
        };
        modelMap.set(key, stat);
      }
      stat.calls++;
      stat.totalDurationMs += m.durationMs;
      if (m.status === 'failed') {
        stat.failedCount++;
      } else if (m.status !== 'cancelled') {
        stat.completedCount++;
        stat._completedDurationSum += m.durationMs;
        stat.minDurationMs = Math.min(stat.minDurationMs, m.durationMs);
        stat.maxDurationMs = Math.max(stat.maxDurationMs, m.durationMs);
      }
    }
  }

  const byPreset = [...presetMap.values()]
    .map(({ _scoreSum, _durationSum, _durationCount, ...entry }) => ({
      ...entry,
      averageScore: entry.scoredCount ? Number((_scoreSum / entry.scoredCount).toFixed(2)) : null,
      avgDurationMs: _durationCount > 0 ? Math.round(_durationSum / _durationCount) : null
    }))
    .sort((a, b) => b.total - a.total || a.presetName.localeCompare(b.presetName, 'zh-CN'));

  const byModel = [...modelMap.values()]
    .map(({ _completedDurationSum, minDurationMs, maxDurationMs, ...stat }) => {
      const denom = stat.completedCount > 0 ? stat.completedCount : stat.calls;
      const num = stat.completedCount > 0 ? _completedDurationSum : stat.totalDurationMs;
      return {
        ...stat,
        avgDurationMs: denom > 0 ? Math.round(num / denom) : 0,
        minDurationMs: Number.isFinite(minDurationMs) ? minDurationMs : (stat.calls > 0 ? Math.round(stat.totalDurationMs / stat.calls) : 0),
        maxDurationMs: stat.completedCount > 0 ? maxDurationMs : (stat.calls > 0 ? Math.round(stat.totalDurationMs / stat.calls) : 0)
      };
    })
    .sort((a, b) => b.calls - a.calls || a.avgDurationMs - b.avgDurationMs);

  return {
    total: list.length,
    byState,
    scoredCount,
    submittedCount,
    pendingReviewCount,
    pausedCount,
    uncertainStateCount,
    blankCount,
    averageScore: scoredCount ? Number((scoreSum / scoredCount).toFixed(2)) : null,
    correctionCount,
    meaningfulCorrectionCount,
    correctionRate: scoredCount ? Number((correctionCount / scoredCount).toFixed(4)) : 0,
    dualEval: {
      total: dualEvalTotal,
      arbitrated: dualEvalArbitrated,
      arbitrationRate: dualEvalTotal ? Number((dualEvalArbitrated / dualEvalTotal).toFixed(4)) : 0
    },
    recognition: {
      uncertainCount: recognitionUncertainCount
    },
    verification: {
      gradingIssueCount,
      policyIssueCount,
      consistencyIssueCount,
      formatWarningCount
    },
    usage: {
      trackedRecords,
      calls,
      inputTokens,
      outputTokens,
      totalTokens,
      cachedTokens,
      reasoningTokens,
      cacheHitRate: inputTokens > 0 ? Number((cachedTokens / inputTokens).toFixed(4)) : 0,
      avgTokensPerRecord: trackedRecords > 0 ? Math.round(totalTokens / trackedRecords) : 0
    },
    timing: {
      trackedRecords: timingRecords,
      totalPaperDurationMs,
      totalGradingDurationMs,
      avgPaperDurationMs: timingRecords > 0 ? Math.round(totalPaperDurationMs / timingRecords) : null,
      avgGradingDurationMs: gradingTimingRecords > 0 ? Math.round(totalGradingDurationMs / gradingTimingRecords) : null,
      byModel
    },
    byPreset
  };
}
