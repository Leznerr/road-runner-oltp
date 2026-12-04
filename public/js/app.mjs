import { createRequest, showState } from './api.mjs';
import { setupConcurrency } from './concurrency.mjs';
import { setupHealth } from './health.mjs';
import { setupMascots } from './motion.mjs';
import { setupOrders } from './orders.mjs';
import { setupReplication } from './replication.mjs';
import { setupRecovery } from './recovery.mjs';

const main = document.querySelector('main');
const views = new Map([...main.querySelectorAll('[data-view]')].map((element) => [element.dataset.view, element]));
const navigation = document.querySelector('#navigation');
const sidebar = navigation.closest('.sidebar');
const links = [...navigation.querySelectorAll('a')];
const menuButton = document.querySelector('.menu-button');
const mobile = window.matchMedia('(max-width: 55rem)');
const reduced = window.matchMedia('(prefers-reduced-motion: reduce)');
const sectionName = document.querySelector('#section-name');
const pageName = document.querySelector('#page-name');
const breadcrumbDivider = document.querySelector('.crumb-divider');
let active;

function setupReports() {
  const form = document.querySelector('#report-form');
  const status = document.querySelector('#report-status');
  const output = document.querySelector('#report-text');
  const request = createRequest(form.querySelector('button'), status, 'reports');

  function reset() {
    request.stop();
    output.hidden = true;
    output.textContent = '';
    showState(status, 'No report generated', 'Select a report type and choose Generate Report.');
  }

  form.addEventListener('change', reset);
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    if (request.pending) return;
    const type = new FormData(form).get('type');
    output.hidden = true;
    output.textContent = '';
    request.run({
      path: '/api/reports?' + new URLSearchParams({ type }),
      type: 'text',
      loading: 'Generating report…',
      onSuccess(text) {
        if (text.trim()) {
          output.textContent = text;
          output.hidden = false;
          showState(status, 'Report generated', '', 'success');
        } else {
          showState(status, 'Report returned no text', 'The report completed with an empty response.');
        }
      },
    });
  });

  return () => {
    if (request.pending) reset();
  };
}

const orders = setupOrders(views.get('orders'));
const leaveReports = setupReports();
setupConcurrency(views.get('concurrency'));
const health = setupHealth(views.get('node-status'));
const replication = setupReplication(views.get('replication'));
const recovery = setupRecovery(views.get('recovery'));
const mascots = setupMascots(reduced);
const routeOrder = [...views.keys()];

function setMenu(open) {
  menuButton.setAttribute('aria-expanded', String(open));
  const collapsed = mobile.matches && !open;
  navigation.inert = collapsed;
  navigation.hidden = collapsed;
}

function menuIsOpen() {
  return mobile.matches && menuButton.getAttribute('aria-expanded') === 'true';
}
function renderRoute(shouldFocus) {
  const hash = location.hash.slice(1);
  const route = !hash || hash === 'main-content' ? 'overview' : views.has(hash) ? hash : 'not-found';
  const view = views.get(route);
  if (route === active) return;
  if (active === 'orders') orders.leave();
  if (active === 'reports') leaveReports();
  if (active === 'node-status') health.stop();
  if (active === 'replication') replication.stop();
  if (active === 'recovery') recovery.stop();
  if (active === 'overview') mascots.stopHero();
  if (shouldFocus) {
    view.dataset.enter = routeOrder.indexOf(route) < routeOrder.indexOf(active) ? 'backward' : 'forward';
  }
  active = route;

  for (const element of views.values()) element.hidden = element !== view;
  for (const link of links) {
    if (link.hash === '#' + route) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }

  const name = view.dataset.title || 'Overview';
  const section = view.dataset.section || '';
  sectionName.textContent = section;
  sectionName.hidden = !section;
  breadcrumbDivider.hidden = !section;
  pageName.textContent = name;
  document.title = route === 'overview' ? 'Road Runner | Distributed order operations' : name + ' | Road Runner';

  setMenu(false);
  if (shouldFocus) {
    view.querySelector('h1').focus({ preventScroll: true });
    window.scrollTo(0, 0);
  }
  if (route === 'orders') orders.show();
  if (route === 'node-status') health.refresh();
  if (route === 'replication') replication.refresh();
  if (route === 'recovery') recovery.refresh();
  if (route === 'overview') mascots.resumeHero();
}

document.querySelector('.skip-link').addEventListener('click', (event) => {
  event.preventDefault();
  main.focus();
});
menuButton.addEventListener('click', () => setMenu(!menuIsOpen()));
navigation.addEventListener('click', (event) => {
  const link = event.target.closest('a');
  if (mobile.matches && link?.getAttribute('aria-current') === 'page') {
    setMenu(false);
    views.get(active).querySelector('h1').focus();
  }
});
sidebar.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && menuIsOpen()) {
    setMenu(false);
    menuButton.focus();
  }
});
for (const eventName of ['pointerdown', 'focusin']) {
  document.addEventListener(eventName, (event) => {
    if (menuIsOpen() && !sidebar.contains(event.target)) setMenu(false);
  });
}
mobile.addEventListener('change', () => {
  if (mobile.matches && navigation.contains(document.activeElement)) menuButton.focus();
  if (!mobile.matches && document.activeElement === menuButton) {
    (navigation.querySelector('[aria-current]') || links[0]).focus();
  }
  setMenu(false);
});
window.addEventListener('hashchange', () => renderRoute(true));
renderRoute(false);
document.documentElement.classList.add('console-ready');
