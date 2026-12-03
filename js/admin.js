(function () {
  "use strict";

  function updateVisibilityState(toggle, input) {
    const isVisible = input.type === "text";
    const label = toggle.querySelector("[data-toggle-label]");
    toggle.setAttribute("aria-pressed", String(isVisible));
    toggle.setAttribute("aria-label", window.AEManagerI18n.getText(isVisible ? "admin.tokenVisibilityShown" : "admin.tokenVisibilityHidden"));
    if (label) label.textContent = window.AEManagerI18n.getText(isVisible ? label.dataset.hideKey : label.dataset.showKey);
  }

  function initAdminPage() {
    document.querySelectorAll("[data-password-toggle]").forEach((toggle) => {
      const input = document.getElementById(toggle.dataset.passwordToggle);
      if (!input) return;
      updateVisibilityState(toggle, input);
      toggle.addEventListener("click", () => {
        input.type = input.type === "password" ? "text" : "password";
        updateVisibilityState(toggle, input);
      });
    });

    document.getElementById("admin-form")?.addEventListener("submit", (event) => {
      event.preventDefault();
      const status = document.getElementById("form-status");
      if (status) {
        status.textContent = window.AEManagerI18n.getText("admin.formNotice");
        status.classList.add("is-visible");
      }
    });

    window.AEManagerI18n.init({
      onLanguageChange: () => {
        document.querySelectorAll("[data-password-toggle]").forEach((toggle) => {
          const input = document.getElementById(toggle.dataset.passwordToggle);
          if (input) updateVisibilityState(toggle, input);
        });
      }
    });
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", initAdminPage, { once: true });
  } else {
    initAdminPage();
  }
}());
