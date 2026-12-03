(function () {
  "use strict";

  const translations = {
    en: {
      "meta.homeTitle": "AE Manager — Manage your AE. Your way.",
      "meta.adminTitle": "AE Manager — Admin access",
      "a11y.home": "AE Manager home",
      "a11y.language": "Language",
      "a11y.preview": "AE Manager utility preview",
      "nav.admin": "Admin",
      "nav.backHome": "Back to home",
      "hero.eyebrow": "AFTER EFFECTS TOOLKIT",
      "hero.title": "Manage your AE.<br><em>Your way.</em>",
      "hero.description": "A simple way to manage your After Effects plugins, scripts and presets. Download once, install anywhere.",
      "hero.download": "Download Utility",
      "hero.compatibility": "Windows · After Effects",
      "hero.comingSoon": "Coming soon — the utility is being prepared.",
      "preview.library": "RESOURCE LIBRARY",
      "preview.title": "Your toolkit, in one place.",
      "preview.ready": "Ready to install",
      "preview.version": "AE 2024 · 2025",
      "preview.caption": "One catalog. Every setup.",
      "preview.motionTools": "Motion Tools",
      "preview.scripts": "Scripts · 24 MB",
      "preview.typePresets": "Type Presets",
      "preview.presets": "Presets · 86 MB",
      "preview.colorToolkit": "Color Toolkit",
      "preview.plugin": "Plugin · 142 MB",
      "footer.telegram": "Telegram contact",
      "footer.placeholder": "URL to be configured",
      "footer.note": "Built for focused workflows.",
      "admin.eyebrow": "PRIVATE WORKSPACE",
      "admin.title": "Admin access",
      "admin.description": "Connect the project services to manage the public catalog and resource archives.",
      "admin.privateNote": "Private administrator credentials only",
      "admin.panelKicker": "SERVICE CONNECTION",
      "admin.panelTitle": "Connect your workspace",
      "admin.phaseBadge": "PHASE 1",
      "admin.phaseNotice": "API connection is planned for the next phase. Nothing is sent or saved in this frontend preview.",
      "admin.githubLabel": "GitHub Personal Access Token",
      "admin.githubPlaceholder": "Paste your GitHub token",
      "admin.githubHelp": "Used to manage the GitHub repository and update <code>plugins.json</code>.",
      "admin.hfLabel": "Hugging Face Access Token",
      "admin.hfPlaceholder": "Paste your Hugging Face token",
      "admin.hfHelp": "Used to upload and manage ZIP archives in the project's Hugging Face Dataset.",
      "admin.show": "Show",
      "admin.hide": "Hide",
      "admin.connect": "Connect / Continue",
      "admin.formNotice": "Connection validation will be available in Phase 2.",
      "admin.footer": "AE Manager administration · Frontend preview",
      "admin.memoryOnly": "Tokens stay in browser memory",
      "admin.tokenVisibilityShown": "Token is visible",
      "admin.tokenVisibilityHidden": "Token is hidden"
    },
    ru: {
      "meta.homeTitle": "AE Manager — Управляйте AE по-своему",
      "meta.adminTitle": "AE Manager — Доступ администратора",
      "a11y.home": "Главная AE Manager",
      "a11y.language": "Язык",
      "a11y.preview": "Предпросмотр утилиты AE Manager",
      "nav.admin": "Админ",
      "nav.backHome": "На главную",
      "hero.eyebrow": "ИНСТРУМЕНТЫ ДЛЯ AFTER EFFECTS",
      "hero.title": "Управляйте AE.<br><em>По-своему.</em>",
      "hero.description": "Простой способ управлять плагинами, скриптами и пресетами After Effects. Скачайте один раз — устанавливайте где угодно.",
      "hero.download": "Скачать утилиту",
      "hero.compatibility": "Windows · After Effects",
      "hero.comingSoon": "Скоро — утилита готовится к выпуску.",
      "preview.library": "БИБЛИОТЕКА РЕСУРСОВ",
      "preview.title": "Весь набор — в одном месте.",
      "preview.ready": "Готово к установке",
      "preview.version": "AE 2024 · 2025",
      "preview.caption": "Один каталог. Любая система.",
      "preview.motionTools": "Инструменты движения",
      "preview.scripts": "Скрипты · 24 МБ",
      "preview.typePresets": "Пресеты текста",
      "preview.presets": "Пресеты · 86 МБ",
      "preview.colorToolkit": "Набор цвета",
      "preview.plugin": "Плагин · 142 МБ",
      "footer.telegram": "Связаться в Telegram",
      "footer.placeholder": "URL будет добавлен",
      "footer.note": "Для сосредоточенной работы.",
      "admin.eyebrow": "ПРИВАТНОЕ ПРОСТРАНСТВО",
      "admin.title": "Доступ администратора",
      "admin.description": "Подключите сервисы проекта, чтобы управлять публичным каталогом и архивами ресурсов.",
      "admin.privateNote": "Только для личных учетных данных администратора",
      "admin.panelKicker": "ПОДКЛЮЧЕНИЕ СЕРВИСОВ",
      "admin.panelTitle": "Подключите рабочее пространство",
      "admin.phaseBadge": "ЭТАП 1",
      "admin.phaseNotice": "Подключение API запланировано на следующий этап. В этом макете данные никуда не отправляются и не сохраняются.",
      "admin.githubLabel": "Персональный токен GitHub",
      "admin.githubPlaceholder": "Вставьте токен GitHub",
      "admin.githubHelp": "Для управления репозиторием GitHub и обновления <code>plugins.json</code>.",
      "admin.hfLabel": "Токен доступа Hugging Face",
      "admin.hfPlaceholder": "Вставьте токен Hugging Face",
      "admin.hfHelp": "Для загрузки и управления ZIP-архивами в Dataset проекта на Hugging Face.",
      "admin.show": "Показать",
      "admin.hide": "Скрыть",
      "admin.connect": "Подключить / продолжить",
      "admin.formNotice": "Проверка подключения будет доступна на этапе 2.",
      "admin.footer": "Администрирование AE Manager · Предпросмотр интерфейса",
      "admin.memoryOnly": "Токены остаются в памяти браузера",
      "admin.tokenVisibilityShown": "Токен отображается",
      "admin.tokenVisibilityHidden": "Токен скрыт"
    }
  };

  const storageKey = "ae-manager-language";
  let currentLanguage = "en";
  let onLanguageChange = null;

  function getStoredLanguage() {
    try {
      const savedLanguage = window.localStorage.getItem(storageKey);
      return savedLanguage === "ru" || savedLanguage === "en" ? savedLanguage : "en";
    } catch (error) {
      return "en";
    }
  }

  function getText(key, language) {
    const dictionary = translations[language] || translations.en;
    return dictionary[key] || translations.en[key] || key;
  }

  function applyLanguage(language) {
    currentLanguage = language === "ru" ? "ru" : "en";
    document.documentElement.lang = currentLanguage;

    document.querySelectorAll("[data-i18n]").forEach((element) => {
      element.innerHTML = getText(element.dataset.i18n, currentLanguage);
    });
    document.querySelectorAll("[data-i18n-placeholder]").forEach((element) => {
      element.setAttribute("placeholder", getText(element.dataset.i18nPlaceholder, currentLanguage));
    });
    document.querySelectorAll("[data-i18n-aria-label]").forEach((element) => {
      element.setAttribute("aria-label", getText(element.dataset.i18nAriaLabel, currentLanguage));
    });
    document.querySelectorAll("[data-language]").forEach((button) => {
      const isActive = button.dataset.language === currentLanguage;
      button.classList.toggle("is-active", isActive);
      button.setAttribute("aria-pressed", String(isActive));
    });
    document.querySelectorAll("[data-toggle-label]").forEach((label) => {
      const input = document.getElementById(label.closest("[data-password-toggle]")?.dataset.passwordToggle || "");
      const isVisible = input?.type === "text";
      label.textContent = getText(isVisible ? label.dataset.hideKey : label.dataset.showKey, currentLanguage);
    });
    document.title = getText(document.querySelector("title")?.dataset.i18n || "meta.homeTitle", currentLanguage);

    if (typeof onLanguageChange === "function") onLanguageChange(currentLanguage);
  }

  function setLanguage(language) {
    const nextLanguage = language === "ru" ? "ru" : "en";
    try { window.localStorage.setItem(storageKey, nextLanguage); } catch (error) { /* Preference storage is optional. */ }
    applyLanguage(nextLanguage);
  }

  function init(options) {
    onLanguageChange = options?.onLanguageChange || null;
    document.querySelectorAll("[data-language]").forEach((button) => {
      button.addEventListener("click", () => setLanguage(button.dataset.language));
    });
    applyLanguage(getStoredLanguage());
  }

  window.AEManagerI18n = { getText, init, applyLanguage, setLanguage, getLanguage: () => currentLanguage };
}());
