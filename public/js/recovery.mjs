import { createRequest, RequestFailure, showState } from './api.mjs';

const NODE_LABELS = {
  central: 'Node 1 (central)',
  odd: 'Node 2 (odd)',
  even: 'Node 3 (even)',
};

const VALID_NODES = new Set(['central', 'odd', 'even']);

function nodeLabel(nodeKey) {
  return NODE_LABELS[nodeKey] || nodeKey || '—';
}

function appendRow(tbody, cells) {
  const tr = document.createElement('tr');
  for (const [text, numeric] of cells) {
    const td = document.createElement('td');
    if (numeric) td.classList.add('numeric');
    td.textContent = String(text);
    tr.append(td);
  }
  tbody.append(tr);
}

function readRecoveryStatus(value) {
  if (!value || !VALID_NODES.has(value.servedBy) || !Array.isArray(value.logs)) {
    throw new RequestFailure('UNEXPECTED_RESPONSE');
  }
  return value;
}

function readReplayResult(value) {
  if (!value || !Array.isArray(value.results)) {
    throw new RequestFailure('UNEXPECTED_RESPONSE');
  }
  return value;
}

export function summarizeResults(results) {
  if (!Array.isArray(results) || results.length === 0) {
    return { tone: 'neutral', title: 'No replay targets returned', detail: 'Nothing was replayed.' };
  }
  let applied = 0;
  let partial = 0;
  let skipped = 0;
  let failed = 0;
  let remaining = 0;
  let alreadyDone = 0;
  const incompleteTargets = [];
  for (const r of results) {
    applied += Number(r.applied || 0);
    partial += Number(r.partiallyApplied || 0);
    skipped += Number(r.skippedStale || 0);
    failed += Number(r.failed || 0);
    remaining += Number(r.remaining || 0);
    alreadyDone += Number(r.alreadyApplied || 0) + Number(r.alreadyHandled || 0);
    if (r.status !== 'completed' || (Array.isArray(r.unreachableLogs) && r.unreachableLogs.length > 0)) {
      incompleteTargets.push(`${r.targetNode} (${r.status})`);
    }
  }
  const counts = `Applied ${applied}, already settled ${alreadyDone}, partial ${partial}, skipped stale ${skipped}, failed ${failed}, remaining ${remaining}.`;
  if (incompleteTargets.length > 0 || failed > 0 || remaining > 0) {
    return {
      tone: 'warning',
      title: 'Replay finished with remaining work or errors',
      detail: `${counts} Incomplete: ${incompleteTargets.join(', ') || 'none'}.`,
    };
  }
  if (partial > 0 || skipped > 0) {
    return {
      tone: 'warning',
      title: 'Replay finished with conflict skips',
      detail: `${counts} Review unresolved conflicts before marking data converged.`,
    };
  }
  return {
    tone: 'success',
    title: 'Replay completed',
    detail: counts,
  };
}

export function setupRecovery(view) {
  const rowsBody = view.querySelector('#recovery-rows');
  const statusEl = view.querySelector('#recovery-status');
  const replayStatusEl = view.querySelector('#recovery-replay-status');
  const targetSelect = view.querySelector('#recovery-target');
  const refreshButton = view.querySelector('#refresh-recovery');
  const replayButton = view.querySelector('#run-recovery-replay');
  const statusRequest = createRequest(refreshButton, statusEl, 'recovery');
  const replayRequest = createRequest(replayButton, replayStatusEl, 'recovery');

  function renderLogs(data) {
    rowsBody.textContent = '';

    let unreachableCount = 0;
    let pendingCount = 0;
    let conflictCount = 0;

    for (const entry of data.logs) {
      const outbox = nodeLabel(entry.logNode);
      if (!entry.reachable) {
        unreachableCount += 1;
        appendRow(rowsBody, [[outbox], ['Unreachable'], ['—'], ['unreachable'], ['—', true]]);
        continue;
      }
      const counts = Array.isArray(entry.counts) ? entry.counts : [];
      if (counts.length === 0) {
        appendRow(rowsBody, [[outbox], ['Reachable'], ['All'], ['clean'], [0, true]]);
        continue;
      }
      for (const item of counts) {
        const count = Number(item.count || 0);
        if (item.status === 'pending') pendingCount += count;
        if (item.status === 'partially_applied' || item.status === 'skipped_stale') conflictCount += count;
        appendRow(rowsBody, [
          [outbox],
          ['Reachable'],
          [nodeLabel(item.targetNode)],
          [item.status],
          [count, true],
        ]);
      }
    }

    const servedBy = `Served by ${nodeLabel(data.servedBy)}.`;
    if (unreachableCount > 0) {
      showState(
        statusEl,
        'Outboxes partially unreachable',
        `${unreachableCount} outbox node${unreachableCount === 1 ? '' : 's'} could not be queried. ${servedBy}`,
        'warning'
      );
    } else if (pendingCount > 0) {
      showState(
        statusEl,
        'Pending catch-up writes present',
        `${pendingCount} missed write${pendingCount === 1 ? '' : 's'} queued for replay. ${servedBy}`,
        'warning'
      );
    } else if (conflictCount > 0) {
      showState(
        statusEl,
        'Recovery conflicts recorded',
        `${conflictCount} replayed record${conflictCount === 1 ? '' : 's'} ended partial or stale. ${servedBy}`,
        'warning'
      );
    } else {
      showState(
        statusEl,
        'All outboxes clean',
        `No pending missed writes across reachable outboxes. ${servedBy}`,
        'success'
      );
    }
  }

  function loadStatus() {
    statusRequest.run({
      path: '/api/recovery/status',
      loading: 'Loading recovery outboxes…',
      onSuccess(value) {
        renderLogs(readRecoveryStatus(value));
      },
    });
  }

  function triggerReplay() {
    const target = targetSelect.value;
    const query = target ? `?target=${encodeURIComponent(target)}` : '';
    replayRequest.run({
      path: `/api/recovery/replay${query}`,
      method: 'POST',
      loading: target
        ? `Replaying pending entries for ${nodeLabel(target)}…`
        : 'Replaying pending entries across all nodes…',
      onSuccess(value) {
        const parsed = readReplayResult(value);
        const summary = summarizeResults(parsed.results);
        showState(replayStatusEl, summary.title, summary.detail, summary.tone);
        loadStatus();
      },
    });
  }

  refreshButton.addEventListener('click', loadStatus);
  replayButton.addEventListener('click', triggerReplay);

  return {
    refresh: loadStatus,
    stop() {
      statusRequest.stop();
      replayRequest.stop();
    },
  };
}
