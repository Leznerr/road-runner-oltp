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

export function setupOrders(view) {
  const $ = (selector) => view.querySelector(selector);
  const form = $('#order-search');
  const search = $('#search-orders');
  const clear = $('#clear-filters');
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
      onSuccess(value) {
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
        showState(detailStatus, 'Order details loaded', '', 'success');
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
    showState(status, 'Ready to search', 'Enter filters or search across all orders.');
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
      onSuccess(value) {
        const list = readOrderList(value);
        const limit = Number(query.get('limit'));
        if (list.length > limit) throw new RequestFailure('UNEXPECTED_RESPONSE');
        currentPage = page;
        renderRows(list);
        const column = [...view.querySelectorAll('[data-column]')].find((item) => item.dataset.column === query.get('sortBy'));
        column?.setAttribute('aria-sort', query.get('sortDir') === 'DESC' ? 'descending' : 'ascending');
        setPage('Page ' + page, page > 1, list.length === limit && page < 1000);
        if (list.length) {
          showState(status, list.length + (list.length === 1 ? ' order on this page' : ' orders on this page'), '', 'success');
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
  clear.addEventListener('click', () => {
    for (const key of filters) form.elements[key].value = '';
    clearValidation();
    searchRequest.stop();
    closeDetail();
    ready();
  });

  previous.addEventListener('click', () => {
    if (previous.getAttribute('aria-disabled') === 'false') loadPage(currentPage - 1);
  });
  next.addEventListener('click', () => {
    if (next.getAttribute('aria-disabled') === 'false') loadPage(currentPage + 1);
  });
  $('#close-detail').addEventListener('click', () => closeDetail(true));

  return () => {
    if (searchRequest.stop()) ready();
    closeDetail();
  };
}
