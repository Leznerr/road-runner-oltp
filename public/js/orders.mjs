import { createRequest, RequestFailure, showState } from './api.mjs';

const filters = ['orderNumber', 'userId', 'deliveryRiderId', 'dateFrom', 'dateTo'];
const sortKeys = ['sortBy', 'sortDir', 'limit'];
const columns = [
  ['id', 'ID', true],
  ['orderNumber', 'Order Number', false],
  ['userId', 'Customer ID', true],
  ['deliveryDate', 'Delivery Date', false],
  ['deliveryRiderId', 'Delivery Rider ID', true],
];

export function orderQuery(values, page) {
  const query = new URLSearchParams({ page: String(page) });
  for (const key of [...filters, ...sortKeys]) {
    const value = values.get(key)?.trim();
    if (value) query.set(key, value);
  }
  return query;
}

export function hasFilters(query) {
  return filters.some((key) => query.has(key));
}

function validId(value) {
  return Number.isInteger(value) && value >= 1 && value <= 2147483647;
}

function isDatabaseInteger(value) {
  return Number.isInteger(value) && value >= -2147483648 && value <= 2147483647;
}

function validDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) || value < '0100-01-01') return false;
  const date = new Date(value + 'T00:00:00Z');
  return Number.isFinite(date.valueOf()) && date.toISOString().slice(0, 10) === value;
}

function readOrder(value) {
  if (!value || !validId(value.id) || !isDatabaseInteger(value.userId) || !isDatabaseInteger(value.deliveryRiderId) ||
      typeof value.orderNumber !== 'string' || [...value.orderNumber].length > 50 || !validDate(value.deliveryDate)) {
    throw new RequestFailure('UNEXPECTED_RESPONSE');
  }
  return value;
}

// The published route has no success envelope. Accept canonical rows only.
// Bind a pagination envelope here when the order query contract is approved.
export function readOrderList(value) {
  if (!Array.isArray(value)) throw new RequestFailure('UNEXPECTED_RESPONSE');
  return value.map(readOrder);
}

const fragmentNames = new Set(['odd', 'even']);
const copyNames = { central: 'Node 1 (central)', odd: 'the odd fragment', even: 'the even fragment', fragments: 'the fragments' };

// Warning for a read that is incomplete or may be out of date, or null when it is neither.
export function readNotice(headers) {
  const source = headers.get('X-Read-Source');
  const freshness = headers.get('X-Read-Freshness');
  const missing = (headers.get('X-Read-Missing') ?? '').split(',').filter((name) => fragmentNames.has(name));
  if (missing.length) {
    return {
      tone: 'warning',
      title: 'Incomplete results: part of the data is unreachable',
      description: 'Node 1 (central) and the ' + missing.join(' and ') + ' fragment cannot be reached, so ' +
        missing.join('- and ') + '-numbered orders are missing from this list. The rest may also be out of date.',
    };
  }
  if (freshness === 'catching-up') {
    return {
      tone: 'warning',
      title: 'Results may be out of date',
      description: 'Some changes have not reached ' + (copyNames[source] ?? 'this copy') +
        ' yet; recovery is applying them. Search again shortly to see them.',
    };
  }
  if (source && source !== 'central') {
    return {
      tone: 'warning',
      title: 'Results may be out of date',
      description: 'Node 1 (central) is unavailable, so these results come from the fragment copies. ' +
        'Changes that had not reached them before the outage are not shown.',
    };
  }
  if (freshness === 'unverified') {
    return {
      tone: 'warning',
      title: 'Could not confirm results are up to date',
      description: 'A recovery log could not be read or still has unresolved conflicts, so some changes may differ from ' +
        (copyNames[source] ?? 'Node 1 (central)') + '.',
    };
  }
  return null;
}

export const writeModes = Object.freeze(['add', 'edit', 'delete']);
const writeFields = [
  ['orderNumber', 'Order number'],
  ['userId', 'Customer ID'],
  ['deliveryDate', 'Delivery date'],
  ['deliveryRiderId', 'Delivery rider ID'],
];
const nodeIds = new Set(['central', 'odd', 'even']);
const isolationLevels = new Set(['READ UNCOMMITTED', 'READ COMMITTED', 'REPEATABLE READ', 'SERIALIZABLE']);
const replicationStates = new Set(['pending', 'applied', 'failed']);

function trimmed(values, key) {
  const value = values.get(key);
  return typeof value === 'string' ? value.trim() : '';
}

// Returns [field, message] for the first invalid editor input, or null.
export function writeIssue(mode, values) {
  if (!writeModes.includes(mode)) return ['mode', 'Choose a change type.'];
  if (mode !== 'add') {
    const id = trimmed(values, 'id');
    if (!/^\d+$/.test(id) || !validId(Number(id))) {
      return ['id', 'Order ID must be a whole number from 1 to 2,147,483,647.'];
    }
  }
  if (mode === 'delete') {
    return values.get('confirm') === 'on' ? null : ['confirm', 'Confirm that the order should be deleted.'];
  }
  let filled = 0;
  for (const [key, label] of writeFields) {
    const value = trimmed(values, key);
    if (!value) {
      if (mode === 'add') return [key, label + ' is required.'];
      continue;
    }
    filled += 1;
    if (key === 'orderNumber' && [...value].length > 50) return [key, 'Order number must be 50 characters or fewer.'];
    if ((key === 'userId' || key === 'deliveryRiderId') && (!/^\d+$/.test(value) || !validId(Number(value)))) {
      return [key, label + ' must be a whole number from 1 to 2,147,483,647.'];
    }
    if (key === 'deliveryDate' && !validDate(value)) return [key, 'Enter a valid delivery date.'];
  }
  if (mode === 'edit' && filled === 0) return ['orderNumber', 'Change at least one field.'];
  return null;
}

// Builds the JSON body for POST/PATCH. Edit mode omits blank fields; delete sends no body.
export function writePayload(mode, values) {
  if (mode === 'delete') return undefined;
  const body = {};
  for (const [key] of writeFields) {
    const value = trimmed(values, key);
    if (!value) continue;
    body[key] = key === 'userId' || key === 'deliveryRiderId' ? Number(value) : value;
  }
  return Object.keys(body).length ? body : null;
}

// Validates the coordinator's write response before anything is rendered.
export function readWriteResult(value) {
  const order = value?.order ?? value?.deleted;
  const meta = value?.meta;
  const replication = value?.replication;
  if (!meta || !nodeIds.has(meta.writeNode) || !isolationLevels.has(meta.isolationLevel) ||
      !Number.isInteger(meta.attempts) || meta.attempts < 1 ||
      !Number.isFinite(meta.lockWaitMs) || meta.lockWaitMs < 0 ||
      !replication || !replicationStates.has(replication.status)) {
    throw new RequestFailure('UNEXPECTED_RESPONSE');
  }
  const divergedColumns = Array.isArray(replication.divergedColumns)
    ? replication.divergedColumns.filter((c) => typeof c === 'string')
    : [];
  return {
    order: readOrder(order),
    meta,
    replication: {
      status: replication.status,
      code: typeof replication.code === 'string' ? replication.code : undefined,
      ...(divergedColumns.length ? { divergedColumns } : {}),
    },
  };
}

function validationIssue(query, form) {
  for (const [key, label] of [['userId', 'Customer ID'], ['deliveryRiderId', 'Delivery rider ID']]) {
    const value = query.get(key);
    if (value && (!/^\d+$/.test(value) || !validId(Number(value)))) {
      return [key, label + ' must be a whole number from 1 to 2,147,483,647.'];
    }
  }
  for (const key of ['dateFrom', 'dateTo']) {
    const value = query.get(key);
    if (form.elements[key].validity.badInput || (value && !validDate(value))) {
      return [key, 'Enter a valid delivery date.'];
    }
  }
  if (query.has('dateFrom') && query.has('dateTo') && query.get('dateFrom') > query.get('dateTo')) {
    return ['dateTo', 'Set the end date on or after the start date.'];
  }
  return null;
}

const submitLabels = { add: 'Add Order', edit: 'Save Changes', delete: 'Delete Order' };
const modeHints = {
  add: 'Enter all four fields. The order ID is assigned automatically.',
  edit: 'Enter the order ID, then only the fields to change. Leave a field blank to keep its current value.',
  delete: 'Enter the order ID and confirm the deletion.',
};
const replicationLabels = {
  pending: 'Pending (replication module not connected)',
  applied: 'Applied to the other copy',
  failed: 'Failed (recovery will retry)',
};

// Explains the replication outcome, including writes queued behind earlier missed writes.
export function replicationText(replication) {
  if (replication.status === 'pending' && replication.code === 'QUEUED_BEHIND_PENDING') {
    return 'Queued behind earlier missed changes (recovery will apply them in order)';
  }
  if (replication.code === 'REPLICATION_DIVERGED' && replication.divergedColumns?.length) {
    return 'Partially replicated; target remains diverged in ' + replication.divergedColumns.join(', ') + ' (REPLICATION_DIVERGED)';
  }
  return replicationLabels[replication.status] + (replication.code ? ' (' + replication.code + ')' : '');
}

// Status line under a successful write, in plain words.
export function writeOutcomeText(meta, replication) {
  if (meta.coordination && meta.coordination.mode === 'degraded') {
    return 'Node 1 (central) is unavailable: the change is saved on ' + meta.writeNode +
      ' and will sync to Node 1 when it recovers.';
  }
  if (replication.code === 'REPLICATION_DIVERGED') {
    const cols = replication.divergedColumns?.length ? ' in ' + replication.divergedColumns.join(', ') : '';
    return 'Committed on ' + meta.writeNode + '; the other copy remains diverged' + cols + ' and needs reconciliation.';
  }
  if (replication.status === 'applied') return 'Both copies are up to date.';
  return 'The change is committed on ' + meta.writeNode + '; the other copy will catch up.';
}

function setupEditor(view) {
  const $ = (selector) => view.querySelector(selector);
  const form = $('#order-editor');
  const submit = $('#editor-submit');
  const submitLabel = submit.querySelector('span');
  const submitIcon = submit.querySelector('svg');
  const hint = $('#editor-hint');
  const validation = $('#editor-validation');
  const status = $('#write-status');
  const result = $('#write-result');
  const confirmText = $('#editor-confirm-text');
  const request = createRequest(submit, status, 'write');
  let invalidField;

  const mode = () => new FormData(form).get('mode');

  function clearValidation() {
    invalidField?.removeAttribute('aria-invalid');
    invalidField?.removeAttribute('aria-describedby');
    invalidField = undefined;
    validation.hidden = true;
    validation.textContent = '';
  }

  function applyMode() {
    const current = mode();
    for (const element of form.querySelectorAll('[data-modes]')) {
      const visible = element.dataset.modes.split(' ').includes(current);
      element.hidden = !visible;
      for (const input of element.querySelectorAll('input')) input.disabled = !visible;
    }
    hint.textContent = modeHints[current];
    submitLabel.textContent = submitLabels[current];
    submit.classList.toggle('danger-button', current === 'delete');
    submit.classList.toggle('primary-button', current !== 'delete');
    // SVGElement has no `hidden` IDL property, so set the attribute directly.
    submitIcon.toggleAttribute('hidden', current !== 'add');
    updateConfirmText();
    clearValidation();
  }

  function updateConfirmText() {
    const id = form.elements.id.value.trim();
    confirmText.textContent = id ? 'I understand order ' + id + ' will be deleted.' : 'I understand this order will be deleted.';
  }

  function showResult(op, { order, meta, replication }) {
    const rows = [
      ['Order ID', order.id],
      ['Order number', order.orderNumber],
      ['Write node', meta.writeNode],
      ['Isolation level', meta.isolationLevel],
      ['Lock wait', meta.lockWaitMs + ' ms'],
      ['Attempts', meta.attempts],
      ['Replication', replicationText(replication)],
    ];
    if (meta.coordination && Array.isArray(meta.coordination.lockNodes)) {
      rows.splice(3, 0, ['Coordination', (meta.coordination.mode === 'degraded' ? 'Degraded (Node 1 down)' : 'Normal') +
        ' · locks on ' + meta.coordination.lockNodes.join(' + ')]);
    }
    result.replaceChildren(...rows.map(([label, value]) => {
      const item = document.createElement('div');
      const term = document.createElement('dt');
      const definition = document.createElement('dd');
      term.textContent = label;
      definition.textContent = String(value);
      item.append(term, definition);
      return item;
    }));
    result.hidden = false;
    document.dispatchEvent(new CustomEvent('roadrunner:write', {
      detail: { op, id: order.id, ...meta, replication: replication.status },
    }));
  }

  function setMode(next, order) {
    form.elements.mode.value = next;
    applyMode();
    form.elements.id.value = String(order.id);
    for (const [key] of writeFields) form.elements[key].value = next === 'edit' ? String(order[key]) : '';
    form.elements.confirm.checked = false;
    updateConfirmText();
    result.hidden = true;
    showState(status, next === 'edit' ? 'Editing order ' + order.id : 'Ready to delete order ' + order.id,
      next === 'edit' ? 'Change the fields, then choose Save Changes.' : 'Confirm the deletion, then choose Delete Order.');
    $('#editor-heading').focus();
  }

  form.addEventListener('change', (event) => {
    if (event.target.name === 'mode') {
      request.stop();
      result.hidden = true;
      applyMode();
      showState(status, 'No changes submitted', modeHints[mode()]);
    }
  });
  form.addEventListener('input', (event) => {
    if (event.target.name === 'id') updateConfirmText();
    if (invalidField === event.target) clearValidation();
  });

  form.addEventListener('submit', (event) => {
    event.preventDefault();
    if (request.pending) return;
    clearValidation();
    const current = mode();
    const values = new FormData(form);
    const issue = writeIssue(current, values);
    if (issue) {
      invalidField = form.elements[issue[0]];
      invalidField?.setAttribute('aria-invalid', 'true');
      invalidField?.setAttribute('aria-describedby', validation.id);
      validation.hidden = false;
      validation.textContent = issue[1];
      invalidField?.focus();
      return;
    }
    const id = values.get('id')?.trim();
    const target = current === 'add'
      ? { path: '/api/orders', method: 'POST', loading: 'Adding order…', done: 'Order added' }
      : current === 'edit'
        ? { path: '/api/orders/' + id, method: 'PATCH', loading: 'Saving changes…', done: 'Order updated' }
        : { path: '/api/orders/' + id, method: 'DELETE', loading: 'Deleting order…', done: 'Order deleted' };
    result.hidden = true;
    request.run({
      path: target.path,
      method: target.method,
      body: writePayload(current, values),
      loading: target.loading,
      onSuccess(value) {
        const written = readWriteResult(value);
        showResult(current, written);
        showState(status, target.done + ' (ID ' + written.order.id + ')',
          writeOutcomeText(written.meta, written.replication),
          written.replication.status === 'applied' ? 'success' : 'warning');
        // Clear inputs that would repeat the same change if submitted again.
        if (current === 'add') for (const [key] of writeFields) form.elements[key].value = '';
        if (current === 'delete') {
          form.elements.id.value = '';
          form.elements.confirm.checked = false;
          updateConfirmText();
        }
      },
    });
  });

  $('#editor-reset').addEventListener('click', () => {
    request.stop();
    form.reset();
    result.hidden = true;
    applyMode();
    showState(status, 'No changes submitted', 'Choose a change type and fill in the order fields.');
  });

  applyMode();
  return { setMode, stop: () => request.stop() };
}

export function setupOrders(view) {
  const $ = (selector) => view.querySelector(selector);
  const form = $('#order-search');
  const search = $('#search-orders');
  const clear = $('#clear-filters');
  const viewAll = $('#view-all-orders');
  const status = $('#order-status');
  const validation = $('#order-validation');
  const rows = $('#order-rows');
  const scrollRegion = $('.table-scroll');
  const tableHint = $('#table-hint');
  const pageStatus = $('#page-status');
  const previous = $('#previous-page');
  const next = $('#next-page');
  const detail = $('#order-detail');
  const detailHeading = $('#detail-heading');
  const detailStatus = $('#detail-status');
  const detailFields = $('#detail-fields');
  const searchRequest = createRequest(search, status, 'orders');
  const detailRequest = createRequest(null, detailStatus, 'detail');
  const detailEdit = $('#detail-edit');
  const detailDelete = $('#detail-delete');
  const editor = setupEditor(view);
  let detailOrder;
  let submitted;
  let currentPage;
  let pagination;
  let detailTrigger;
  let invalidField;

  function clearValidation() {
    invalidField?.removeAttribute('aria-invalid');
    invalidField?.removeAttribute('aria-describedby');
    invalidField = undefined;
    validation.hidden = true;
    validation.textContent = '';
  }

  function closeDetail(restoreFocus = false) {
    detailRequest.stop();
    detailOrder = undefined;
    detailEdit.disabled = true;
    detailDelete.disabled = true;
    detail.hidden = true;
    detailFields.replaceChildren();
    if (restoreFocus && detailTrigger?.isConnected) detailTrigger.focus();
    detailTrigger = undefined;
  }

  function showDetail(orderId, trigger) {
    closeDetail();
    detailTrigger = trigger;
    detail.hidden = false;
    detailFields.hidden = true;
    detailStatus.hidden = false;
    detailHeading.textContent = 'Order ' + orderId;
    detailHeading.focus();
    detailRequest.run({
      path: '/api/orders/' + orderId,
      loading: 'Loading order details…',
      onSuccess(value, headers) {
        const order = readOrder(value);
        if (order.id !== orderId) throw new RequestFailure('UNEXPECTED_RESPONSE');
        for (const [key, label] of columns) {
          const item = document.createElement('div');
          const term = document.createElement('dt');
          const definition = document.createElement('dd');
          term.textContent = label;
          definition.textContent = order[key];
          item.append(term, definition);
          detailFields.append(item);
        }
        detailFields.hidden = false;
        detailOrder = order;
        detailEdit.disabled = false;
        detailDelete.disabled = false;
        const notice = readNotice(headers);
        if (notice) showState(detailStatus, notice.title, notice.description, notice.tone);
        else showState(detailStatus, 'Order details loaded', '', 'success');
      },
    });
  }

  function renderRows(list) {
    const fragment = document.createDocumentFragment();
    for (const order of list) {
      const row = document.createElement('tr');
      for (const [key, , numeric] of columns) {
        const cell = document.createElement('td');
        if (numeric) cell.classList.add('numeric');
        if (key === 'orderNumber') {
          const button = document.createElement('button');
          button.type = 'button';
          button.className = 'record-link';
          button.textContent = order.orderNumber || String(order.id);
          button.addEventListener('click', () => showDetail(order.id, button));
          cell.append(button);
        } else {
          cell.textContent = order[key];
        }
        row.append(cell);
      }
      fragment.append(row);
    }
    rows.replaceChildren(fragment);
    updateScrollRegion();
  }

  function updateScrollRegion() {
    const overflows = scrollRegion.scrollWidth > scrollRegion.clientWidth;
    scrollRegion.tabIndex = overflows ? 0 : -1;
    tableHint.hidden = !overflows;
    if (overflows) scrollRegion.setAttribute('aria-describedby', tableHint.id);
    else scrollRegion.removeAttribute('aria-describedby');
  }
  new ResizeObserver(updateScrollRegion).observe(scrollRegion);

  function renderPagination() {
    const changed = currentPage !== undefined &&
      String(orderQuery(new FormData(form), 1)) !== String(orderQuery(submitted, 1));
    pageStatus.textContent = changed ? 'Search to apply changes before paging.' : pagination.label;
    previous.setAttribute('aria-disabled', String(changed || !pagination.canPrevious));
    next.setAttribute('aria-disabled', String(changed || !pagination.canNext));
  }

  function setPage(label, canPrevious = false, canNext = false) {
    pagination = { label, canPrevious, canNext };
    renderPagination();
  }

  function resetResults() {
    currentPage = undefined;
    rows.replaceChildren();
    view.querySelector('[aria-sort]')?.removeAttribute('aria-sort');
    setPage('No page loaded');
  }

  function ready() {
    submitted = undefined;
    resetResults();
    showState(status, 'No orders loaded', 'Choose View All Orders or enter filters.');
  }

  function loadPage(page) {
    if (searchRequest.pending) return;
    closeDetail();
    resetResults();
    setPage('Loading page…');
    const query = orderQuery(submitted, page);
    searchRequest.run({
      path: '/api/orders?' + query,
      loading: 'Searching orders…',
      onSuccess(value, headers) {
        const list = readOrderList(value);
        const limit = Number(query.get('limit'));
        if (list.length > limit) throw new RequestFailure('UNEXPECTED_RESPONSE');
        currentPage = page;
        renderRows(list);
        const column = [...view.querySelectorAll('[data-column]')].find((item) => item.dataset.column === query.get('sortBy'));
        column?.setAttribute('aria-sort', query.get('sortDir') === 'DESC' ? 'descending' : 'ascending');
        setPage('Page ' + page, page > 1, list.length === limit && page < 1000);
        const notice = readNotice(headers);
        if (notice) {
          const count = list.length === 1 ? '1 order on this page' : list.length + ' orders on this page';
          showState(status, notice.title, count + '. ' + notice.description, notice.tone);
        } else if (list.length) {
          const count = list.length + (list.length === 1 ? ' order on this page' : ' orders on this page');
          showState(status, hasFilters(query) ? count : 'Showing all orders · ' + count, '', 'success');
        } else if (page > 1) {
          showState(status, 'No orders on this page', 'Go back to the previous page.');
        } else {
          showState(status, 'No matching orders', 'Adjust the filters and search again.');
        }
      },
      onFailure() {
        currentPage = page > 1 ? page : undefined;
        setPage('Page unavailable', page > 1);
      },
    });
  }

  form.addEventListener('submit', (event) => {
    event.preventDefault();
    if (searchRequest.pending) return;
    clearValidation();
    const values = new FormData(form);
    const issue = validationIssue(orderQuery(values, 1), form);
    if (issue) {
      invalidField = form.elements[issue[0]];
      invalidField.setAttribute('aria-invalid', 'true');
      invalidField.setAttribute('aria-describedby', validation.id);
      validation.hidden = false;
      validation.textContent = issue[1];
      invalidField.focus();
      return;
    }
    submitted = values;
    loadPage(1);
  });

  form.addEventListener('input', (event) => {
    if (currentPage !== undefined) renderPagination();
    if (!invalidField) return;
    if (invalidField === event.target) {
      clearValidation();
    } else if (invalidField.name.startsWith('date') && event.target.name?.startsWith('date')) {
      const issue = validationIssue(orderQuery(new FormData(form), 1), form);
      if (issue?.[0] !== invalidField.name) clearValidation();
    }
  });
  function clearFilterInputs() {
    for (const key of filters) form.elements[key].value = '';
    clearValidation();
    searchRequest.stop();
    closeDetail();
  }

  // Loads every order, keeping the chosen sort and rows per page.
  function viewAllOrders() {
    clearFilterInputs();
    submitted = new FormData(form);
    loadPage(1);
  }

  clear.addEventListener('click', () => {
    clearFilterInputs();
    ready();
  });
  viewAll.addEventListener('click', viewAllOrders);

  previous.addEventListener('click', () => {
    if (previous.getAttribute('aria-disabled') === 'false') loadPage(currentPage - 1);
  });
  next.addEventListener('click', () => {
    if (next.getAttribute('aria-disabled') === 'false') loadPage(currentPage + 1);
  });
  $('#close-detail').addEventListener('click', () => closeDetail(true));
  detailEdit.addEventListener('click', () => detailOrder && editor.setMode('edit', detailOrder));
  detailDelete.addEventListener('click', () => detailOrder && editor.setMode('delete', detailOrder));

  return {
    // First visit (or after a cancelled load): show all orders instead of an empty table.
    show() {
      if (currentPage === undefined && !searchRequest.pending) viewAllOrders();
    },
    leave() {
      if (searchRequest.stop()) ready();
      closeDetail();
      editor.stop();
    },
  };
}
