(() => {
  const root = document.documentElement;
  const key = 'road-runner-oltp-theme';
  const system = window.matchMedia('(prefers-color-scheme: dark)');
  const systemTheme = () => system.matches ? 'dark' : 'light';
  root.dataset.systemTheme = systemTheme();
  try {
    const saved = window.localStorage.getItem(key);
    if (saved === 'light' || saved === 'dark') root.dataset.theme = saved;
  } catch {
    // Use the system preference if this browser blocks storage.
  }

  document.addEventListener('DOMContentLoaded', () => {
    const button = document.querySelector('#theme-toggle');
    const isDark = () => (root.dataset.theme || root.dataset.systemTheme) === 'dark';
    const syncButton = () => button.setAttribute('aria-pressed', String(isDark()));
    let release;

    function changePalette(attribute, theme) {
      root.dataset.paletteSwitch = '';
      root.dataset[attribute] = theme;
      cancelAnimationFrame(release);
      release = requestAnimationFrame(() => {
        release = requestAnimationFrame(() => { delete root.dataset.paletteSwitch; });
      });
      syncButton();
    }

    button.addEventListener('click', () => {
      changePalette('theme', isDark() ? 'light' : 'dark');
      try {
        window.localStorage.setItem(key, root.dataset.theme);
      } catch {
        // The selected theme remains active for the current page.
      }
    });

    system.addEventListener('change', () => {
      if (!root.dataset.theme) changePalette('systemTheme', systemTheme());
    });
    syncButton();
    button.hidden = false;
  }, { once: true });
})();
