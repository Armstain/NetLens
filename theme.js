(() => {
  const t = localStorage.getItem('netlensTheme');
  if (t === 'light' || t === 'dark') document.documentElement.dataset.theme = t;
})();
