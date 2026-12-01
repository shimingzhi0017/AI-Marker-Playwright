import {renderResultDetails, formatDurationMs} from './result-details.js';

function wasArbitrated(record) {
  return record.result?.dualEval?.result === 'arbitration'
    || !!record.result?.recognitionArbitration
    || record.originalResult?.dualEval?.result === 'arbitration'
    || !!record.originalResult?.recognitionArbitration;
}

export function createHistoryUI({$, api, states, getPage, setPage, setSelectedRecord, renderImages}) {
  let quickFilter = '';
  let currentItems = [];
  let currentIndex = -1;

  function syncNavButtons() {
    const prev = $('historyRecordPrev'), next = $('historyRecordNext');
    if (prev) prev.disabled = currentIndex <= 0;
    if (next) next.disabled = currentIndex < 0 || currentIndex >= currentItems.length - 1;
  }

  function stepRecord(delta) {
    const nextIdx = currentIndex + delta;
    if (nextIdx < 0 || nextIdx >= currentItems.length) return;
    currentIndex = nextIdx;
    showRecord(currentItems[currentIndex], currentIndex);
  }

  async function renderHistory() {
    const pageSize = Number($('historyPageSize').value) || 50;
    const params = new URLSearchParams({page: String(getPage()), pageSize: String(pageSize)});
    const stateFilter = $('historyFilter').value;
    const search = $('historySearch').value.trim();
    const arbitrated = $('arbitrationFilter').value === 'arbitration' || quickFilter === 'arbitrated';
    if (stateFilter) params.set('state', stateFilter);
    if (search) params.set('search', search);
    if (arbitrated) params.set('arbitrated', '1');
    if (quickFilter === 'corrected') params.set('corrected', '1');
    if (quickFilter === 'alerted') params.set('alerted', '1');
    if (quickFilter === 'gradingIssues') params.set('gradingIssues', '1');

    const [result, metrics] = await Promise.all([
      api('/api/history?' + params),
      api('/api/metrics').catch(() => null)
    ]);
    currentItems = result.items || [];
    setPage(Math.min(result.page, result.totalPages));
    $('historyEmpty').hidden = !!result.total;
    $('historyEmpty').textContent = result.total ? '当前筛选没有匹配记录' : '还没有阅卷记录';
    $('historyCount').textContent = `共 ${result.total} 条`;
    const metricsEl = $('historyMetrics');
    if (metricsEl) {
      if (metrics && metrics.total > 0) {
        const chips = [
          { text: `均分：${metrics.averageScore ?? '—'}`, tone: 'brand' },
          ...(metrics.submittedCount ? [{ text: `已提交 ${metrics.submittedCount}/${metrics.total}`, tone: 'brand' }] : []),
          ...(metrics.dualEval?.total ? [{ text: `仲裁 ${metrics.dualEval.arbitrated}/${metrics.dualEval.total}`, tone: 'info', filter: 'arbitrated' }] : []),
          ...(metrics.correctionCount ? [{ text: `改分 ${metrics.correctionCount} 次`, tone: 'info', filter: 'corrected' }] : []),
          ...(Number.isFinite(metrics.timing?.avgPaperDurationMs) ? [{ text: `均耗时 ${formatDurationMs(metrics.timing.avgPaperDurationMs)}`, tone: 'info' }] : []),
          ...(metrics.usage?.totalTokens ? [{ text: `Token ${metrics.usage.totalTokens}（缓存 ${(metrics.usage.cacheHitRate * 100).toFixed(0)}%）`, tone: 'neutral' }] : []),
          ...((metrics.verification?.policyIssueCount || metrics.verification?.consistencyIssueCount)
            ? [{ text: `核验告警 ${metrics.verification.policyIssueCount + metrics.verification.consistencyIssueCount}`, tone: 'warning', filter: 'alerted' }]
            : []),
          ...(metrics.verification?.gradingIssueCount
            ? [{ text: `规则疑点 ${metrics.verification.gradingIssueCount}`, tone: 'warning', filter: 'gradingIssues' }]
            : [])
        ];
        metricsEl.replaceChildren(...chips.map(chip => {
          const el = document.createElement(chip.filter ? 'button' : 'span');
          if (chip.filter) {
            el.type = 'button';
            el.dataset.filter = chip.filter;
            const active = quickFilter === chip.filter;
            el.classList.toggle('is-active', active);
            el.setAttribute('aria-pressed', String(active));
            el.title = active ? '点击取消此快捷筛选' : '点击按此指标筛选记录';
            el.onclick = () => {
              quickFilter = quickFilter === chip.filter ? '' : chip.filter;
              if (chip.filter === 'arbitrated' && $('arbitrationFilter')) {
                $('arbitrationFilter').value = quickFilter === 'arbitrated' ? 'arbitration' : '';
              }
              setPage(1);
              renderHistory();
            };
          }
          el.classList.add('history-metric-chip');
          el.dataset.tone = chip.tone;
          el.textContent = chip.text;
          return el;
        }));
        metricsEl.hidden = false;
      } else {
        metricsEl.replaceChildren();
        metricsEl.hidden = true;
      }
      let timingPanel = $('historyModelTimings');
      const byModel = metrics?.timing?.byModel || [];
      if (byModel.length > 0) {
        if (!timingPanel) {
          timingPanel = document.createElement('details');
          timingPanel.id = 'historyModelTimings';
          timingPanel.className = 'model-timing-panel';
          metricsEl.after(timingPanel);
        }
        const wasOpen = timingPanel.open;
        const summary = document.createElement('summary');
        const avgGradeText = Number.isFinite(metrics.timing.avgGradingDurationMs)
          ? ` · 单卷AI均耗时 ${formatDurationMs(metrics.timing.avgGradingDurationMs)}`
          : '';
        summary.textContent = `各供应商 / 模型耗时统计（共 ${byModel.length} 个模型${avgGradeText}）`;
        const wrap = document.createElement('div');
        wrap.className = 'table-wrap';
        const table = document.createElement('table');
        table.className = 'model-timing-table';
        const thead = document.createElement('thead');
        const headRow = document.createElement('tr');
        for (const col of ['供应商 / 模型', '调用次数', '平均耗时', '最快', '最慢', '异常次数']) {
          const th = document.createElement('th');
          th.textContent = col;
          headRow.append(th);
        }
        thead.append(headRow);
        const tbody = document.createElement('tbody');
        for (const item of byModel) {
          const tr = document.createElement('tr');
          for (const val of [
            item.key,
            `${item.calls} 次`,
            formatDurationMs(item.avgDurationMs) || '—',
            formatDurationMs(item.minDurationMs) || '—',
            formatDurationMs(item.maxDurationMs) || '—',
            item.failedCount ? `${item.failedCount} 次` : '0'
          ]) {
            const td = document.createElement('td');
            td.textContent = val;
            tr.append(td);
          }
          tbody.append(tr);
        }
        table.append(thead, tbody);
        wrap.append(table);
        timingPanel.replaceChildren(summary, wrap);
        timingPanel.open = wasOpen;
        timingPanel.hidden = false;
      } else if (timingPanel) {
        timingPanel.replaceChildren();
        timingPanel.hidden = true;
      }
    }
    $('historyPage').textContent = `第 ${result.page} / ${result.totalPages} 页`;
    $('historyPrev').disabled = result.page <= 1;
    $('historyNext').disabled = result.page >= result.totalPages;
    $('historyRows').replaceChildren(...currentItems.map((record, index) => renderRow(record, index)));
  }

  function renderRow(record, index) {
    const row = document.createElement('tr');
    for (const value of [new Date(record.time).toLocaleString(), record.presetName, states[record.state] || record.state, record.result?.score ?? '—', record.submissionCode || '—']) {
      const cell = document.createElement('td');
      cell.textContent = value;
      row.append(cell);
    }
    const paperMs = record.timing?.activeDurationMs ?? record.timing?.totalDurationMs ?? record.result?.timing?.gradingDurationMs;
    if (Number.isFinite(paperMs) && paperMs >= 0) {
      const durBadge = document.createElement('span');
      durBadge.className = 'duration-badge';
      durBadge.title = '本卷处理耗时';
      durBadge.textContent = formatDurationMs(paperMs);
      row.children[0].append(document.createTextNode(' '), durBadge);
    }
    if (wasArbitrated(record)) {
      row.classList.add('arbitration-row');
      const badge = document.createElement('span');
      badge.className = 'arbitration-badge';
      badge.textContent = '已仲裁';
      row.children[2].append(document.createTextNode(' '), badge);
    }
    if (record.result?.policyAudit?.issues?.length || record.result?.gradingIssues?.length || record.result?.formatWarning) {
      const alertBadge = document.createElement('span');
      alertBadge.className = 'alert-badge';
      alertBadge.textContent = '核验告警';
      row.children[2].append(document.createTextNode(' '), alertBadge);
    }
    if (record.correctionReason || (record.originalResult && Number.isFinite(record.result?.score) && record.originalResult.score !== record.result.score)) {
      const correctedBadge = document.createElement('span');
      correctedBadge.className = 'corrected-badge';
      correctedBadge.textContent = '已改分';
      row.children[2].append(document.createTextNode(' '), correctedBadge);
    }
    const cell = document.createElement('td');
    const button = document.createElement('button');
    button.textContent = '查看';
    button.onclick = () => showRecord(record, index);
    cell.append(button);
    row.append(cell);
    return row;
  }

  function showRecord(record, index = currentItems.findIndex(item => item.id === record?.id)) {
    currentIndex = index;
    setSelectedRecord(record);
    $('historyDetail').hidden = false;
    renderImages($('historyImages'), record);
    $('historyJson').textContent = JSON.stringify(record, null, 2);
    renderResultDetails($('historyReadable'), record, true);
    for (const id of ['resolveYes', 'resolveNo']) $(id).hidden = !['uncertain', 'submitting'].includes(record.state);
    $('historyDialogTitle').textContent = wasArbitrated(record) ? '评阅详情 · 已仲裁' : '评阅详情';
    if(record.submissionCode) $('historyDialogTitle').textContent += ` · ${record.submissionCode}`;
    syncNavButtons();
    if ($('historyRecordPrev')) $('historyRecordPrev').onclick = () => stepRecord(-1);
    if ($('historyRecordNext')) $('historyRecordNext').onclick = () => stepRecord(1);
    if (!$('historyDialog').open) $('historyDialog').showModal();
    $('historyDialog').scrollTop = 0;
  }

  return {renderHistory, showRecord, stepRecord};
}
