// Apply the saved theme before first paint to avoid a flash.
(function () {
  var t = localStorage.getItem('vm-theme');
  if (!t) t = matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  document.documentElement.dataset.theme = t;

  var MOON = '<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><path fill="currentColor" d="M12 3a9 9 0 1 0 9 9 7 7 0 0 1-9-9z"/></svg>';
  var SUN = '<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="4.5" fill="currentColor"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/></svg>';

  // Every [data-theme-toggle] shows the theme you'll switch TO: a sun in dark mode, a moon in light mode.
  function syncButtons() {
    var dark = document.documentElement.dataset.theme === 'dark';
    var label = dark ? 'Switch to light theme' : 'Switch to dark theme';
    document.querySelectorAll('[data-theme-toggle]').forEach(function (b) {
      b.title = label;
      b.setAttribute('aria-label', label);
      if (b.classList.contains('icon-btn')) b.innerHTML = dark ? SUN : MOON;
      else b.textContent = (dark ? '☀️ ' : '🌙 ') + label;
    });
    var meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.content = dark ? '#0b1220' : '#13306e';
  }
  window.vmToggleTheme = function () {
    var next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
    document.documentElement.dataset.theme = next;
    localStorage.setItem('vm-theme', next);
    syncButtons();
  };
  document.addEventListener('DOMContentLoaded', function () {
    syncButtons();
    document.querySelectorAll('[data-theme-toggle]').forEach(function (b) {
      b.addEventListener('click', window.vmToggleTheme);
    });
  });
})();
