(function () {
  "use strict";

  function initHomePage() {
    const downloadButton = document.getElementById("download-button");
    const downloadStatus = document.getElementById("download-status");
    const placeholderLink = document.querySelector("[data-placeholder-link]");
    const copyrightYear = document.getElementById("copyright-year");

    if (copyrightYear) copyrightYear.textContent = String(new Date().getFullYear());

    downloadButton?.addEventListener("click", () => {
      downloadStatus?.classList.add("is-visible");
      downloadStatus?.focus?.({ preventScroll: true });
    });

    placeholderLink?.addEventListener("click", (event) => {
      event.preventDefault();
    });

    window.AEManagerI18n.init();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", initHomePage, { once: true });
  } else {
    initHomePage();
  }
}());
