(function () {
  // Apply the saved preference before styles and React can paint.
  var theme;
  try { theme = localStorage.getItem('cs409-job-helper:theme:v1'); } catch (_) {}
  document.documentElement.dataset.theme = theme === 'dark' ? 'dark' : 'light';
}());
