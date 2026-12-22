(function () {
  var KEY = "ohtoai-proxy-theme";
  var COLORS = { dark: "#07090c", light: "#f1f3f6" };

  function systemTheme() {
    try {
      return window.matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark";
    } catch (error) {
      return "dark";
    }
  }

  function storedTheme() {
    try {
      var value = localStorage.getItem(KEY);
      return value === "light" || value === "dark" ? value : null;
    } catch (error) {
      return null;
    }
  }

  function apply(theme) {
    document.documentElement.dataset.theme = theme;
    var meta = document.getElementById("theme-color");
    if (meta) meta.setAttribute("content", COLORS[theme] || COLORS.dark);
  }

  apply(storedTheme() || systemTheme());

  try {
    var query = window.matchMedia("(prefers-color-scheme: light)");
    var onChange = function (event) {
      if (!storedTheme()) apply(event.matches ? "light" : "dark");
    };
    if (query.addEventListener) query.addEventListener("change", onChange);
    else if (query.addListener) query.addListener(onChange);
  } catch (error) {
    // Older browsers simply keep the initial theme.
  }
})();
